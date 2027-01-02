# Contributing

Changes to Wallet API follow the A38 method, the working method of DFX. It is defined only in DFXswiss/agent,
<https://github.com/DFXswiss/agent/blob/develop/docs/a38.md>, and is binding here. This file and
[REVIEW.md](REVIEW.md) hold the facts of this repository; how its branches deploy is in the section
"Development and release workflow".

## Architecture rule

Every endpoint reads and writes only the database of this service; only the separate sync service reaches providers
and other programs; the DFX Web Wallet talks to this service only, except the DFX login for buy, sell, swap, the
banking orders of the fiat balance, and granting the read-only DFX history credential, which the rule names (wallet
data, balances and history included, never comes through it), and the device's own requests of scan to pay (approved
decisions D1 and D2: after the user's confirmation the device fetches the invoice from the DFX API itself, takes
the host from its own fixed list and the host and link id from the scanned text, and signs only on an exact match (D1);
for a Lightning address or an LNURL-pay of a host outside the fixed DFX list the device fetches the pay request from the scanned host and the
invoice from the callback that pay request names, on its origin or on another public https host
(DFXswiss/packages#399), and pays exactly that invoice (D2)). The rule is
[docs/architecture-rule.md](docs/architecture-rule.md). It is binding and comes before every other section here. A pull
request that adds an outbound call (HTTP, RPC, websocket, forwarding) to an endpoint, imports a network client outside
`src/sync/`, or lets endpoint code call the sync service is rejected.

`npm run check:architecture` checks the rule; it needs a Postgres database, see the rule. It is the heavy run
`architecture` (section "Heavy test runs"), which never runs in the CI. The rule itself stays binding, and the reviews
check it in the code. Today's violations are listed
in `test/architecture/known-violations.ts`: the check passes with them, fails on every violation that is not listed,
and fails on every listed one that is gone, so each step of [docs/sync-migration-plan.md](docs/sync-migration-plan.md)
removes its entries. Nothing may be added to that list.

## Hard rule: every event reaches the user in under one second, event-based

This rule binds every change in this repository. Nothing is exempt from it without the decision that point 7 describes.

1. **Instant experience.** The user never waits for news. A new transaction, a changed status, a balance, a message,
   an approval: anything that alters what the user sees appears in the open app within one second of the moment our
   systems are able to know of it.
2. **Events from end to end.** Every link of the chain pushes. The source announces the event (a subscription, a
   stream, a webhook, a database notification), the service forwards it immediately, and the app takes it from a
   connection it keeps open (server-sent events or a WebSocket, for example) and displays it.
3. **No timer as the path.** Real events, such as a new transaction or a status change, must not arrive in the system
   or at the user through a cron job, a timer or a polling loop. Checking once a minute does not meet the rule, and
   checking more often does not either where the source can send an event.
4. **Reload compares for real.** The user may request the current state whenever they want. A reload starts a fresh
   comparison with the source immediately instead of merely returning the last stored state, and the app shows that
   the comparison is in progress until its result has arrived.
5. **Reconnect and catch up.** When the open connection breaks, it is re-established without any action of the user,
   and everything missed in between is delivered immediately.
6. **Periodic comparison only as a safety net.** A periodic comparison is allowed solely as an extra that detects lost
   events. It is no substitute for the event path, no user may depend on it, and each event it detects is logged as a
   defect of the event path.
7. **No silent exception for a source without events.** If a source provably provides no events, the pull request
   states the source, the evidence and the fastest way that remains, and the owner decides before the merge.
8. **Violations are defects, old and new.** Code that already breaks this rule is a defect awaiting repair and
   justifies nothing. A path that is added or changed and breaks the rule is a blocking defect in every review.

**What this means in this repository.** In this service only the sync service may reach a source. It has to
store an event as soon as the source announces it, the database has to notify wallet-api in the same transaction, and
wallet-api has to send it to the app through its live stream, `GET /v1/wallet/events`
([README.md](README.md#live-events)). An endpoint that needs work of the sync service, a reload included, has to write
its request row and wake the sync service with a `NOTIFY`; it must not call a source itself.

Today only a part works this way: an incoming Bitcoin transaction comes in over a subscription and is passed on over the
live stream `GET /v1/wallet/events`, and so does a new block of an EVM network with what it changes for an address or for
the contract state of the feature `dEUROFrankencoin`, while the family `evm` is on. The exception there is the history
row of an internal transfer (coins a contract moves inside a call): its source sends no event to this service, so the
sync service asks for it again with later blocks, after a pause of 2 s to 2 min; whether that stands is an open decision
in DFXswiss/wallet-api#457. The DFX history, the fiat
balances, the Spark wallet, the prices and the portfolio are brought up to date by timers, some data of the account sends
no notification, and only three kinds of routes let the user ask for a comparison with the source (reload, point 4).
`GET /v1/wallet/evm/:network/account` and `GET /v1/wallet/portfolio` compare the EVM address of the account with its
chains: the first with each call (the provider's transfer index at most once in ten seconds for one address), the second at most once a minute. The
reload of the contract state of `dEUROFrankencoin` with what its contracts hold of the account's address
([README.md](README.md#reload-of-the-contract-state)) compares both with Ethereum, at most ten times a minute
for one account and once a second for all, and nothing else of the account. The reload of the balances on the chains
([README.md](README.md#reload-of-the-balances)) reads the Bitcoin and EVM addresses of the account again,
and its Spark wallet while a device has a live session, at most four times a minute for one account; not its fiat
balances. Opening a Spark session does wake the sync service with a `NOTIFY`, and it syncs that wallet
as soon as it has opened it, but that is no reload. These are defects under point 8;
[docs/sync-service.md](docs/sync-service.md#process) lists those of the sync service. Within the DFX history the
writes of a swap through DFX are an event path: its payment, what comes in for it, and the transactions of DFX of its
account once the link job stores them wake the matching with a `NOTIFY` in the transaction of the write, and the
interval of the matching is only their safety net, which logs every such write whose notification does not arrive
(beyond the newest 100 writes of one account between two of its matches it logs their number as not judged).

One source provably sends no event (point 7): the public asset list of the DFX API (`GET /v1/asset`), from which the
sync service reads what can be swapped. DFXswiss/backend at commit `0eafa09d6c33459ef68564cf024ca89fb60e8111` has only
the read and the administrator's change of an asset (`src/shared/models/asset/asset.controller.ts:28-62`), no
server-sent event stream, one WebSocket for the payment link devices
(`src/subdomains/core/payment-link/controllers/payment-link.gateway.ts:47`), and no webhook of an asset
(`src/subdomains/generic/user/services/webhook/dto/webhook.dto.ts:3-8`). The fastest way that remains is the read every
five minutes, which logs each change it finds; from the stored list on the change is an event, the kind `swapAssets` of
the live stream ([docs/sync-service.md](docs/sync-service.md#process) and its section "Swap assets").

The architecture rule above and the maximum response time of every endpoint
([docs/response-time-rule.md](docs/response-time-rule.md)) apply to these paths as to all others. The app must take its
events from wallet-api, never directly from a provider or the sync service. The rules of the app's own repository on what
the app decides and connects to are unchanged.

## Affected tests and response times

The rule is defined once, in DFXswiss/agent: [What a pull request tests and measures](https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures).
Here it means:

- The list of the endpoints is `docs/response-times.csv` with the entries in `docs/response-times/`. A renewed row is a
  new file there, so two pull requests that renew one row do not conflict ([README](docs/response-times/README.md));
  `node scripts/response-times/update.js --show` prints the list. `node scripts/response-times/check.js` names the rows that are
  due for a release, with `--base origin/develop` those of a change. The light check `Result lists` runs the latter on a pull
  request and the former on `develop`, as `release gate / response times` does for the release into `main`.
- `node scripts/response-times/measure.js ['<endpoint>' ... | --base <commit>]` measures them on the Postgres server of
  `ARCHITECTURE_TEST_DATABASE_URL` (its role needs `CREATEDB` and `CREATEROLE`). It names an endpoint whose test cases all end refused:
  its value comes from the log of staging or Production, `node scripts/response-times/update.js <log>`.
- `scripts/response-times/refused.js` names the endpoints that refuse every request on purpose, each with its reason;
  only their 403 is measured. Only the owner adds an entry, and an entry goes as soon as its endpoint answers.
- The rule also says when a row may be ignored until a time (its column `ignored_until`). Set and end it with
  `node scripts/response-times/update.js --ignore '<endpoint>' 2027-01-10T00:00:00Z` and `--unignore '<endpoint>'`.
- `.agent/measuring.json` tells the nightly measuring run of agent.dfx.swiss how to renew both lists with the
  commands of this repository. A change of their output or of what they need changes it, `scripts/measuring-setup.sh` and
  `scripts/measuring-time.js` as well. That run alone writes the two CSV files (`--into-file`, `--new`).
- A value over the maximum of its endpoint from the log of Production goes into `docs/production-values.csv` too: that run
  then keeps its row when a test VM was faster (`node scripts/response-times/update.js --keep-production`).
- The maximum of each endpoint and its reason are the columns `max_ms` and `max_reason` of `docs/response-times.csv`. They
  are changed by editing the row in a pull request ([README](docs/response-times/README.md)).

## Where the logic lives

Wallet logic, data preparation, and calculations belong in this repository. DFXswiss/app stays a thin client. A pull
request that leaves that work in the app is incomplete, including work this service does not expose yet. The rule is
`README.md`, section "Where the logic lives".

For Bitcoin and EVM, balances, prices, fees, input selection, destination checks, history, the unsigned payment, and
submission belong in this service. The device holds the seed, derives an address from that seed, signs the WebAuthn
challenge, and signs the unsigned payment. It returns the signed payment.

Spark is behind its switch `walletFamilies.spark` (`src/config/environments/<env>.ts`, which alone says where it is
on) and may be switched on only where it follows the architecture rule; a pull request that switches it on where it
does not is rejected (D1 and D2 do not change that). Its network traffic runs through this service and the sync service, not from the device; the only
requests of the device to another host are those of scan to pay that the architecture rule names (D1 and D2). This
service stores the Spark address and returns destination checks and prices from its database. A lookup of a DFX
payment link goes through this service, which answers from its database; only the sync service contacts the DFX API
for it, and the device checks the invoice once more itself (D1). A Lightning address or an LNURL-pay of another host
is fetched by the device itself (D2); this service makes no request to such a host and stores no lookup of it. A pull
request that moves the seed or the private key into this service in plaintext is incomplete; a seed or an imported
private key reaches it only as device-made ciphertext, section "Seeds: device-encrypted ciphertext only".

## Password accounts are equal to PRF accounts

**A password account is a full DFX Web Wallet account.** This is binding and approved, and every
review checks it: a password-protected wallet is equal in every respect to the wallet of a PRF account. With a passkey that has
PRF, the PRF module signs (it unlocks the key material); with a passkey without PRF, the password signs. The same rule is in
the CONTRIBUTING.md of DFXswiss/app and DFXswiss/packages (`@dfx.swiss/wallet`).

1. An account keeps its seed in one of two ways (`wallet_account.seed_protection`): `prf`, derived on the device from
   the PRF output of the passkey, or `password`, a device-made ciphertext opened with the personal password (feature
   `passwordWallet`, README.md, section "Password wallet"). The two differ in one thing only: the factor that unlocks
   the secrets on the device. Every route, feature and answer of this service is there for both alike, behind the same
   feature switch.
2. Where a route stores, lists or changes a secret (imported seeds, private-key and seed wallets, every later secret), it
   accepts a `passphrase` slot wherever it accepts a `passkey-prf` slot, under the same feature switch plus
   `passwordWallet`, without which no password account exists. The password-derived key takes the role that the PRF
   slot key has for an account with PRF; this service sees neither of them (section "Seeds: device-encrypted ciphertext
   only").
3. A violation is anything that leaves a password account with less than a PRF account: a route, a feature or an answer
   that depends on `seedProtection === 'prf'`, on a `passkey-prf` slot or on PRF results without the same path for a
   password account; a route that refuses a `passphrase` slot for a secret while `passwordWallet` is on; and an answer
   or error that withholds from a password account what a PRF account gets.
4. Allowed differences are only those of the factor itself: the `seedProtection` of a registration, the routes of the
   account's own password seed (`GET` and `POST /v1/wallet/seed`, `POST /v1/wallet/seed/password[/begin]`), and
   the `kdf` of a `passphrase` slot. The refusal of PRF results in a ceremony response is no difference: it holds
   for both. Any other difference needs a decision of the owner, written into this section.
5. A pull request that adds or changes a route or feature of the wallet states in its body how a password account
   gets it, or that it needs no key. Its tests cover it for an account with `seedProtection` `prf` and one with
   `password`, and, where it stores a secret, with a `passkey-prf` and with a `passphrase` slot.
6. Reviews report every violation as a defect, also one that a change only keeps or copies. When this rule was written,
   pull request #131 found no violation in this service; the known violations of the app and of `@dfx.swiss/wallet` are
   listed in their pull requests (DFXswiss/app#1906, DFXswiss/packages#324). No violation may be added.

## Seeds: device-encrypted ciphertext only

Seeds and private keys never reach this service in plaintext. A seed or an imported private key reaches it only as
ciphertext made on the device, never with the key to it, and nothing in the service can decrypt it. Three kinds of
secret are stored this way:

- An imported seed (M-03 part B): the rule for the imported seeds of measure M-03 part B, an approved change of
  this rule. Routes and format:
  README.md, section "Imported seeds".
- The wallet's own seed of an account whose passkey has no PRF (feature `passwordWallet`): the device wraps its data key
  under a key it derives from the user's personal password with Argon2id, and the service stores the ciphertext, the
  wrapped key, and the public Argon2id parameters. The requirements for the DFX Web Wallet ask for passkeys without PRF
  with a mandatory personal password; this approved extension of the rule came with the pull request that adds the
  feature.
  Routes and format: README.md, section "Password wallet".
- An imported private key (a `private-key` wallet, feature `walletManagement`): the product requirements for
  the wallet (section 3: private keys and seeds are encrypted on the device, only encrypted secrets are stored
  centrally) put it under the same rule and format as an imported seed; only its public key arrives in plaintext.
  Routes and format: README.md, section "Wallets".

One key goes the other way: the reload secret of a session (feature `sessionReloadSecret`, README.md, "Reload
secret"). This service makes it, stores it with the session and hands it out only while the session is live; the app
encrypts the recovery words it keeps for a page reload under it as well as under a non-extractable key of the browser,
so a copy of the browser profile cannot open them once the session has ended. The words, their ciphertext and the
browser's key never reach this service, so it still cannot decrypt anything. This approved exception came with the pull
request that adds the feature and answers finding 1 of DFXswiss/app#1878: wallet-api hands out a
per-session secret only while the session is valid, and the stored words are also encrypted with it. A pull
request is incomplete when it lets the reload secret outlive the end of its session (sign-out, revocation) in the
database, hands it out for a session that is not live, or lets that ciphertext reach this service.

One value derived from the personal password reaches this service on purpose, an approved exception: the login proof
of the e-mail login (feature `emailPasswordLogin`, README.md, "E-mail login"), because the wallet must be usable with
an e-mail address and a password only, with the security of the password wallet. The device derives it
with Argon2id under a salt of its own and then HKDF-SHA-256 with its own info, so it is independent of the key of a
passphrase slot and cannot open a seed or a wrapped key; this service keeps only an HMAC of it under a server secret
(`verifier`) and only compares HMACs, so it still derives no key from a password and can decrypt nothing. A pull
request is incomplete when it lets the proof, or the key the device derives it from, open or wrap anything, stores or
logs the proof, or derives the proof or anything else from a password in this service. The confirmation key of an e-mail account (README.md, "E-mail
login", "Transaction confirmation") is no such value: only its public key reaches this service, which verifies Ed25519
signatures with it and derives nothing; a pull request is incomplete when it lets the private key or the seed it comes
from reach this service.

A pull request is incomplete when it lets a seed, a BIP-39 passphrase, a private key, a PRF output, a personal
password, a key derived from one (but the login proof above), a data key, or a key that wraps one reach this service in plaintext (in a request, a
response, a log, the database, or a backup); when it adds code that could decrypt a stored ciphertext or wrapped key, or
derive a key from a password (`test/encrypted-secret/imported-seed.controller.spec.ts` checks `src/` for both); when it
weakens the minimum Argon2id parameters of README.md, section "Password wallet"; or when it logs a stored ciphertext or
wrapped key. The one file that decrypts is the sync service's box of the DFX history credential,
`src/sync/dfx/credential-box.ts` (README.md, section "DFX history"): it opens only a credential that wallet-api sealed to
the sync service's own key, reads no table, and cannot open a stored seed, whose keys never reach the service; the same
test fails for any other file that decrypts and for a change of this file that reads a table. The seal of that
credential in wallet-api, `src/dfx-history/credential-seal.ts`, only encrypts; it derives the key with HKDF-SHA-256 from
the X25519 shared secret of a fresh key pair, never from a password, and the box uses that step. The test applies the
whole forbidden list to both files: the seal may contain exactly that one HKDF call and nothing else of it, the box only
the AES-GCM deciphering of the credential (no HKDF, no WebCrypto key derivation, no password key derivation).

The repository starts with `main` only. On a push to `main`, the `ensure-branches.yml` workflow creates `develop` and
`staging` from the new `main` head when a ref is absent; it never moves an existing branch. `staging` is fed only from
`develop`, through the release pull request (section "Branch flow and deployments").

The release pull requests `develop` -> `staging` and `staging` -> `main` are opened only by the Auto Release PR workflow,
as `github-actions[bot]`. A person does not open them. On the next push to `develop` or `staging`, the workflow closes a
pull request of either pair that anyone else opened and opens its own. It also closes, with a comment and whoever
opened it, every pull request of this repository from `develop` or `staging` into `staging` or `main` that is no pair
(`develop` -> `main`), because it shares the head SHA of a release pull request and fails its "Release source branch"
status. The status "Release PR from the bot" fails any
other author, and the status "Release source branch" fails a pull request into `staging` whose head is not this
repository's `develop` and one into `main` whose head is not this repository's `staging`.

A38 is the review and local CI standard. The job inventory is `.github/a38.json`. The branch scope is
`.github/pr-guard.json`. The Hub of agent.dfx.swiss enforces A38 on pull requests into `develop`: its gate judges A38
with the check run `agent/approval`, which replaces `A38 / report`. Who takes a pull request out of draft is defined in
the A38 method, chapter
[Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges). In
`.github/pr-guard.json` of this repository `lifecycle.auto_ready` and `workflow_approval.enabled` are false.
`staging` and `main` are excluded: their only pull requests are the release pull requests, which carry changes that
already passed A38 on `develop`, so the bot-opened release pull requests get no review records. The Hub reads
`.github/pr-guard.json` from the default branch, so the exclusion of `staging` needs the default branch `develop`
(switch-over steps in the section on the two gates below).

No A38 guard workflow runs in this repository (ADR-871 of DFXswiss/agent, phase 3).

This is a public repository. The trusted `.github/pr-guard.json` sets `"public_ci_on_github": true`, so a pull request
needs no `local_ci` record: the Hub records the reason `public repository`, and the required light checks of
`lifecycle.required_checks` are required before it leaves draft. The required light checks and a pull request without
conflict stay required, and so do the reviews that section "Which reviews a pull request needs" names.

Required before every merge: these npm scripts, the light checks, pass on the head of the pull request. They run in
GitHub Actions on GitHub-hosted runners, one job each of `.github/workflows/wallet-api-ci.yml` (the check name in
brackets), and need no service. Without a green run of every light check on the head the pull request is not merged.
Each run stays under ten minutes: make a slow job faster instead of raising its `timeout-minutes`.

- `npm run format:check` passes (Format).
- `npm run lint` passes (Lint).
- `npm test` passes (Test; the `*.spec.ts` files, without the `*.db-spec.ts` database tests).
- `npm run build` passes (Build).

The fifth light check, `Result lists`, judges the lists of response times and heavy test runs. On a pull request it is
red for the response times alone. The rows of the heavy runs a pull request touches are the commit status
`heavy test rows`: it is no light check, stays red until each touched run is entered green or ignored, and holds Ready
and the merge. So the light checks can be fully green before a heavy run starts, which it does only outside the CI.

The heavy suites need a Postgres database and never run in the CI (section "Heavy test runs"). A person starts them
locally:

- `npm run check:architecture` (Architecture; needs `ARCHITECTURE_TEST_DATABASE_URL`, see
  [docs/architecture-rule.md](docs/architecture-rule.md)).
- `npm run test:sync` (Sync tests; needs `SYNC_TEST_DATABASE_URL`, see
  [docs/sync-service.md](docs/sync-service.md)): the database tests of the sync service, of sending through the
  database, of the price routes and the stored current prices (the migrations `1799110000000-PriceTick` and
  `1799460000000-PriceQuoteSimulated`), of the encrypted secrets (imported seeds and the wallet seed of the password wallet, with the passkey step-up of a password
  change and the migration `1798810000000-PasswordWallet`), of the asset registry with the feature switches
  (`test/wallet-features.spec.ts`), of the receipts of chain transactions, of the pre-computed portfolio (its sync job,
  its routes, and the migrations `1798800000000-PortfolioHistory` and `1799120000000-PortfolioFiatHolding`), of the
  DFX history (its sync jobs, its routes, and the migrations `1798950000000-DfxHistory`,
  `1799130000000-HistoryPayoutKind` and `1799180000000-DfxTransactionAddress`) with its business receipts and
  CoinTracking export, of the swap through DFX (its route and sync job, the swap of a payment, and the migration
  `1799512000000-DfxSwap` with the triggers of its events, and the migration `1799512100000-DfxSwapIndexes`, which
  builds its indexes outside the transaction of the run, and the data source that lets one runner of a database run
  the migrations at a time, `src/database/migration-source.ts`), of the wallets of an account
  (routes, the shared plaintext detector, and the migration `1799010000000-WalletManagement`) with the device accounts of
  hardware wallets (their proof, the migration `1799470000000-DeviceAccounts`, and the migration
  `1799578200000-DeviceAccountIndexes`, which builds its indexes and fills in the rows from before outside the
  transaction of the run, with the helpers of `src/database/migration-steps.ts`), and of the fiat balances
  (their sync jobs, the route, and the migration `1799100000000-FiatBalance`), of the reload secret of a session (the
  route, the migration `1799140000000-SessionReloadSecret`, and its idle limit with the migration
  `1799226000000-SessionLastUse`), of the fee rates (the migrations `1799170000000-FractionalFeeRate` and
  `1799200000000-FeeHistogram`), of the settings of an account and the names of its watch-only wallets (the routes and
  the migration `1799170000000-WalletSettingsNames`), of the contact book (its routes, the migration
  `1799492160000-WalletContacts`, and its live event with the migration `1799561300000-ContactLiveEvents`), of the opaque ids of the history (the migration
  `1799172400000-OpaqueHistoryId`), of the live account events (the stream, its listener, and the triggers of the
  migration `1799210000000-LiveAccountEvents`), of the e-mail login (its routes, keys, throttle and secrets, and the
  migration `1799231000000-EmailLogin`), of the Waystone regtest experiment (its routes, the live path, the sync job of
  its node, and the migrations `1799240000000-WaystoneRegtest` and `1799561961000-WaystoneRulesVersion`),
  of the destination check (`POST /v1/wallet/destination`, `src/destination/`), of the LNURL lookups of scan to pay (the routes, the resolver
  of the sync service, and the migration `1799400000000-LnurlLookup`), of the EVM networks (the client, the budget, the
  start check, the head job, the account data with its jobs, the simulator, the routes, and the migrations
  `1799531400000-EvmChain`, `1799541600000-EvmAccounts`, `1799548800000-EvmReceive` and
  `1799557300000-EvmLiveHeads`), of the reload of the balances (its routes, the job that ends
  it, and the migration `1799561600000-BalanceReload`), of the exchange of ZCHF, FPS
  and WFPS and the dEURO savings (the routes, the sync jobs of the contract state and of the state per address, and the migrations
  `1799553700000-DeuroFrankencoinState`, `1799555000000-DeuroFrankencoinReload` and `1799561200000-DeuroFrankencoinAccount`), of the registration of the wallets' Lightning addresses
  against Breez's LNURL server on regtest (docker-compose.yml, profile `lnurl`; docs/sync-service.md, "Tests"), among them the grants of the two database roles, and 100 % coverage
  of their
  modules; it also runs the passkey database tests (`test/passkey/`), which are not counted in its coverage.
- `npm run test:spark` (Spark tests; needs `SYNC_TEST_DATABASE_URL` as well): the Spark endpoints, their tables and
  grants, and 100 % coverage of `src/spark/` (the BOLT11 decoder of the destination check included) and the Spark
  migrations (`1798200000000-SparkWallet`, `1798360000000-SparkIdentityProof`, `1799240000000-SparkLightningAddress`,
  `1799380000000-SparkSendRenew`,
  `1799390000000-SparkSendSignContext`, `1799410000000-SparkSendLookup`, `1799420000000-SparkReceiveFiat`,
  `1799430000000-SparkSwapPackage`, `1799440000000-SparkSendConfirmation`, `1799450000000-SparkLeafKey`,
  `1799573280000-SparkSendWait`).

### Heavy test runs

The rule stands in [DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures).

A heavy check never runs in the CI: not for a pull request, not for a branch, not by itself and not by hand. Heavy is a
test against a database, a browser or a node, a full-stack E2E, and a coverage run of these suites. No workflow may start
one, also not one with only `workflow_dispatch` or `workflow_call`. The CI does one thing about heavy runs: it judges
whether their rows meet the rules. The runs themselves happen in the nightly measuring run of agent.dfx.swiss
(`.agent/measuring.json`, on `develop`) and with the tool below. `test/workflow-ci-start-rule.spec.ts` fails when a
step of a workflow starts one: by a script of `package.json`, however its call is written, by a heavy jest configuration
or by the tool below. It does not open another script file a step calls, so none of these may start one either. The test
reads the text of a step and does not run it. That it cannot find every constructed spelling is a known limit and no
defect; the rule holds for such a step all the same. A new heavy test joins a run of `test/heavy-runs.json`, never a
workflow.

Only here:

- List: `docs/test-results.csv` with the entries in `docs/test-results/`, which work like those of the response times
  ([README](docs/test-results/README.md)); `node scripts/heavy-runs/enter.js --show` prints it. Definition of the runs:
  `test/heavy-runs.json`; after a run is added or removed there, `node scripts/heavy-runs/enter.js --rows` gives the
  list its rows; the light check Test
  fails when a heavy test belongs to no run or a file of `src/` to no topic
  and is not `central`.
- Start: `node scripts/heavy-runs/run.js '<name>'`, without a name it lists the runs. It needs `npm ci` and Docker. Enter the result:
  `node scripts/heavy-runs/enter.js <log>`.
- Check: `node scripts/heavy-runs/check.js` names the runs that are due for a release, with `--base origin/develop`
  those of a change. The job `Result lists` runs the latter on a pull request, with its verdict as the status
  `heavy test rows`, and the former on `develop`, as `release gate / heavy test runs` does for the release into `main`.
  A change touches a run by its test files and the code of its topic. It also touches one that is new in
  `test/heavy-runs.json`, or whose `command`, `check` or `needs` differs there from the commit the branch left its base
  at; when the runs of that commit cannot be read, the check fails.
- Ignore a row until a time: `node scripts/heavy-runs/enter.js --ignore '<name>' 2027-01-10T00:00:00Z`, and end it with
  `--unignore '<name>'`.
- `lightning address registration` and `sync coverage` need root for a line in `/etc/hosts`, `waystone acceptance` the
  tools of a C++ build.
- The runs of a suite's parts collect no coverage. The 100 % of `jest.sync.config.js` and `jest.spark.config.js` is
  judged by the runs `sync coverage` and `spark coverage` (`suite` in `test/heavy-runs.json`): each starts the whole
  suite in one process and is red below the threshold. They own no file, so a change of a test or of `src/` does
  not make them due, and the nightly measuring run renews their rows. Only a pull request that adds such a run, or
  changes what it starts, has to run it. The measuring run gives a run the cores of its last one, and memory comes with them:
  start `sync coverage` in a VM of 8 cores (16 GiB) and `spark coverage` in one of 4 (8 GiB).

The A38 job inventory (`.github/a38.json`) and the required checks of `.github/pr-guard.json` name only the light
checks Format, Lint, Build and Test; `Result lists` counts through the required workflow, whose whole run has to
succeed. It is listed as an exclusion in the inventory. The rule that decides which checks start when is the
section "CI start rule" below.

The time limits keep every run of a pull request or a push, waiting included, under ten minutes, except
`breez-lnurl-image.yml`:

- `wallet-api-ci.yml`: the jobs run in parallel with 8 minutes each. Its concurrency group is the branch, never the
  commit: a newer push to the branch cancels the run of the older commit through
  `cancel-light-wallet-api-ci.yml`, and a newer start for the same branch cancels the older run, so no run waits.
- `cancel-light-wallet-api-ci.yml`: no runner; its only job is skipped.
- `release-pr-author.yml`, `release-source-branch.yml`: 1 minute each, for the release pull requests only. They only
  signal a pull request event; their completion starts `release-pr-status.yml`.
  A newer event of the same pull request cancels the older signal.
- `release-pr-status.yml`: 3 minutes. Its runs share one concurrency group, so a run waits at most 3 minutes for the one
  before it and ends within 6 minutes; signal and status end within 7 minutes after GitHub starts the signal run. Its
  sweep every 10 minutes is no pull request or push run and has the same 3-minute limit.
- `release-gate-main.yml`: 4 minutes (it judges in seconds and waits for nothing), for the release pull
  request into `main` only. Its runs share one concurrency group, so a run waits at most 4 minutes for the one before it
  and ends within 8 minutes.
- `wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml`: build 5 minutes, then promote 2 minutes. A promote
  waits for the promote of the same tag in progress (a newer promote replaces a waiting one), so build, wait and promote
  end within 9 minutes.
- `auto-release-pr.yaml` waits for its own run in progress (a newer run replaces a waiting one): 4 minutes, so wait and
  run end within 8 minutes.
- `ensure-branches.yml`: 5 minutes; a newer push to `main` cancels the older run, the newer one does the same work.
- `breez-lnurl-image.yml`: check 5 minutes, key 5 minutes, build 30 minutes, publish 10 minutes. It compiles the Breez LNURL server with
  its release profile, only when the revision tag is not published yet, after a push to `develop` that changes
  `docker/breez-lnurl/` or the workflow, or a start by hand on `develop`
  ([docs/release-image.md](docs/release-image.md), "Image of the Breez LNURL server").
  A run also waits for the one in progress, so even one that ends after its check can take longer than ten minutes.

The workflows use GitHub-hosted runners only, never self-hosted ones: `test/workflow-runners.spec.ts` (part of
`npm test`) fails on a `runs-on` that is not one of its GitHub-hosted labels, because a job whose label no runner serves
waits in the queue without an error. The same test checks that no workflow runs the retired A38 guard action. Pull
requests from forks get no secret: the checks
of a pull request read none, its token is read-only (but for the release gate, below, and the commit statuses of the
light checks, section "The result of the light checks"), and nothing is built for deployment or published from a pull
request; images are published only on a push to `develop`, `staging` or `main` or by `workflow_dispatch`. Every action
from outside this repository is pinned to a full commit SHA.

No workflow uses `pull_request_target`; `test/workflow-triggers.spec.ts` (part of `npm test`) fails if one does. But
for the two exceptions below, a check of a pull request has a read-only token and reads no secret, and work that needs a
write permission or a secret is split: an unprivileged `pull_request` workflow only names the event, and a `workflow_run` workflow that
runs from the default branch and never checks out or runs pull request code does the privileged part. The release
statuses work this way, within the CI start rule (section "CI start rule"): `release-pr-author.yml` and
`release-source-branch.yml` run without permissions only for the release pull requests (into `staging` or `main`, their
jobs only for `develop` -> `staging` and `staging` -> `main` from this repository, opened by `github-actions[bot]`),
and `release-pr-status.yml` follows their completion through `workflow_run` (below). An ordinary pull request has no
signal run. The Hub of agent.dfx.swiss reads the review records, the `local_ci` record and the light runs of a pull
request itself; no workflow of this repository follows them.

The first exception is the release gate: the job of `release-gate-main.yml` runs on `pull_request` with
`statuses: write`, to post its statuses; every other permission it has is read. It runs only for `staging` ->
`main` from this repository, checks out the default branch, never the pull request, and runs the script from there. Its
workflow file comes from the merge commit of the pull request, whose head `staging` holds only reviewed changes.

The second exception is the light checks (`wallet-api-ci.yml`): their jobs run the code of the head (`npm ci`, the build,
the tests) with a token that has `statuses: write`, to post the result of a dispatched run. They read no secret, and no
command of the head is given the token (section "The result of the light checks"). The residual risk is accepted, as in
ADR-2111 of DFXswiss/agent: code of the head that got hold of the job's token, for example by writing to `GITHUB_ENV` or
`GITHUB_PATH` and so changing what the last step runs, could post any commit status of this repository, `release gate`
included. Such code need not have been reviewed: the Hub starts the light checks after Review 1, but without one for the
pull requests that section "The Hub starts the light checks" names, and a person with write access can start them by
hand. The Hub never starts them for a fork.

The two gates of pull requests into `staging` and `main` are the commit statuses "Release PR from the bot" (the author
is `github-actions[bot]`) and "Release source branch" (the head is `develop` of this repository for a pull request into
`staging`, `staging` of this repository for one into `main`, and that `staging` head carries no non-merge commit that is
on neither `main` nor `develop`, such as a commit made on `staging` or a squash or rebase merge of the release; the
sweep reads this through the compare API). `release-pr-status.yml` posts them with
`statuses: write`. It runs from the default branch only, so a pull request cannot change it: on a `schedule` every 10
minutes, on `workflow_dispatch`, and, for speed, on `workflow_run` when a signal completes: `release-pr-author.yml`
("Release PR author", job "Release PR author signal"), `release-source-branch.yml` ("Release source branch", job
"Release source branch signal"). The signals run on `pull_request` without permissions and run
nothing of the pull request; their jobs run only for the release pull requests (another pull request into `staging` or
`main` gets its failing statuses from the sweep, section "CI start rule"). Every run reads all open pull requests into `staging` and `main` through the API (never
`workflow_run.pull_requests` or artifacts) and posts both statuses on each head, `failure` for every pull request whose
author is not the bot, whose head is not the expected branch of this repository, or, into `main`, whose `staging` head
carries a non-merge commit on neither `main` nor `develop`, also when its signal run is missing.

"Release source branch" also fails when `scripts/release-ancestry.sh` fails for the pull request: head and base must
have exactly one merge base, and into `main` every commit of `main` outside the `staging` head must be a release merge
of `staging` (a merge commit on the first-parent chain of `main` whose second parent is on `staging`). GitHub judges a
pull request against one merge base; with two (for example after `staging` was recreated from `main` while releases
still went `develop` -> `main`) it may report a conflict for content that merges cleanly (DFXswiss/app#1854). The
compare API returns one merge base and cannot tell, so `release-pr-status.yml` checks out the default branch with the
history of every branch and fetches the head commit of the pull request as objects only; the script is the default
branch's. `auto-release-pr.yaml` runs the same script for each pair before it skips an open release pull request or
opens a new one and fails its run when the script fails. The repair the script prints is a merge commit built locally
(`git merge origin/main` on a branch of `staging`, merged into `staging` through a pull request), because a pull
request between the two branches on GitHub shows the same false conflict. `test/release-ancestry.spec.ts` runs the
script's cases (`scripts/release-ancestry.test.sh`).
A pull request that deletes or renames its signal workflows therefore still gets a failing status within one sweep. A
fork pull request's signal run may wait for the approval of its workflows; the sweep does not wait for it.

Statuses belong to a commit, not to a pull request. Every open pull request into `staging` or `main` at the same head
SHA is judged, and one failure fails the status of that SHA. So a pull request from a fork whose head is the SHA of
`develop` shows the bot pull request's green statuses only until the next run of `release-pr-status.yml` (at most one
sweep, about 10 minutes); then both pull requests show the failure until the fork pull request is closed.

What GitHub does when a check run and a commit status share a required name: "If a check and a commit status have the
same name, both must pass when that name is required"
(<https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks>).
A pull request that adds its own job named "Release PR from the bot" or "Release source branch" therefore does not pass
the branch rule while the status of that name fails. What remains:

- Before the first status of a new head arrives (one signal run, or at most one sweep of about 10 minutes when the
  signals are removed), only such a faked check run carries the name, and nothing documented makes GitHub wait for the
  status: in that window the branch rule does not block the merge.
- A pull request from a branch of this repository can give its own `pull_request` job `statuses: write` and post a
  passing status under either name, which stands until the next run of `release-pr-status.yml`. A fork pull request
  cannot; its token is read-only.

Both are open as long as the branch rules accept the names from GitHub Actions, because the jobs of a pull request and
`release-pr-status.yml` share that source. The fix is to require both names from a dedicated source the pull request
cannot use: a GitHub App whose key is stored only in an environment that only the release branches may deploy to, with
the required checks of the branch rules of `staging` and `main` pinned to that app, and `release-pr-status.yml` posting
the statuses with that app's token. Until then the branch rules of `staging` and `main` must require exactly the two
names, "Release PR from the bot" and "Release source branch", and accept them as commit statuses set by GitHub Actions;
the signal jobs have other names, and with no status and no check run of a required name the merge stays blocked.

The default branch decides which definition runs: GitHub runs a `workflow_run` workflow, `issue_comment` and `schedule`
only from the default branch, and the Hub of agent.dfx.swiss reads `.github/pr-guard.json` from there. The default
branch must therefore be `develop`. While it is still `main`, the old files of `main` run: the first release pull request
`develop` -> `staging` is held by A38 (the old `pr-guard.json` of `main` does not exclude `staging`) and gets no
"Release source branch" status, and the first `staging` -> `main` gets the failing old status "Main only from develop"
from the old `main-pr-status.yml` of `main`.

Required admin steps of the switch-over, after this change is merged into `develop` and before the first release pull
request is merged:

1. Set the default branch to `develop`. This starts `release-pr-status.yml` and makes the Hub read the new
   `pr-guard.json`.
2. Branch rule of `main`: require "Release PR from the bot" and "Release source branch" instead of "Main only from
   develop" (and no longer "Full-stack E2E", which no run posts any more).
3. Branch rule of `staging`: require "Release PR from the bot", "Release source branch" and the checks of
   `wallet-api-ci.yml`.
4. Close the old release pull request `develop` -> `main`; it fails "Release source branch" and is replaced by
   `develop` -> `staging`.
5. Branch rule of `main`: also require the status "release gate" (section "Test and review protocol"); the item
   statuses `release gate / <item>` are information and need not be required. Never require the job of
   `release-gate-main.yml` or that workflow: it ends green while the gate is pending.

Reviews follow [REVIEW.md](REVIEW.md).

Keep changes scoped to this service. Wallet API owns its database and its session tokens; it does not implement customer
identity verification, purchasing, selling, swaps, or banking orders for another service. Its one link to an account of
another service is the read-only DFX history link (README.md, section "DFX history"; table `dfx_link`): the user
grants it, the sync service reads the business transactions and the fiat balances of the DFX account with it (README.md,
"Fiat balances"), and nothing in this service can buy, sell, change, refund, or place an order through it. The banking
orders and their deposit instructions (and buy and sell, as before) go from the wallet to the DFX API through the DFX
login, and the order of a swap through DFX may go the same way: the first exception of the architecture rule. This rule
is approved.

## Every API call within the maximum of its endpoint

The rule is defined in the A38 method, chapter
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times). Facts of this
repository:

- It holds for every call of this service. Every endpoint has its own maximum in its row of `docs/response-times.csv`,
  500 ms by default; a higher one needs a reason there, which the reviews judge. What is measured and the known
  violations are in the decision record [docs/response-time-rule.md](docs/response-time-rule.md).
- A database statement behind a call that alone takes longer than 500 ms, or than the maximum of its endpoint where that
  is higher, breaks the rule as well.
- No call reaches another system inside the request, as the architecture rule says: the sync service does it, and the
  request reads the stored result.
- A pull request that adds or changes a call, or a statement behind it, shows that it holds the rule at a volume like
  production's; a measurement on an empty or small database is no proof.
- Only the measurement of the response times judges the rule (section "Affected tests and response times",
  `scripts/response-times/`, `docs/response-times.csv`). No test of this repository, light or heavy, fails because a
  request, a statement or other work took longer than a time bound, and no row of `docs/test-results.csv` is red or
  ignored for such a time. The figures that `test/send/bitcoin-speed-up-volume.db-spec.ts` prints at a volume like
  production's are information for a pull request and judge nothing.

## Internal content belongs in DFXswiss/intern

Internal work plans, roadmaps, audits and similar are documented only in the private repository [DFXswiss/intern](https://github.com/DFXswiss/intern). This repository contains only what belongs to it and describes only the current state: no history, no "planned"/roadmap/TODO content.

This section is the single allowed mention of a private repository in this repository.

## Language and rule texts

The language of everything in this repository and the wording of its rules are defined in the A38 method, chapter
[Language](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#language). Facts of this repository: the reason
and the date of a decision belong in the pull request that brings it, not in the rule text. The only exceptions to the
language and the wording are the required `DE:` block of a pull request text ("Pull request text" below), the
user-facing translations of the receipts (the text catalog `src/receipts/receipt-texts.ts`, one catalog per language,
and its samples in `test/receipts/samples/`), and the sentences a test requires word for word: those of section "CI start rule" that `test/workflow-ci-start-rule.spec.ts` pins (`CI_RULE_SENTENCES`,
`DRAFT_ORDER_RULE` and the further sentences it expects); such a sentence changes only together with its test. A pull
request brings every
line it adds or changes in line with this rule; older text it does not touch is no defect of that pull request and is
brought in line when it is next changed.

## Pull request text

The text of a pull request is defined in the A38 method, chapter
[Pull request text and notes](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-text-and-notes).
Facts of this repository:

- The release pull requests that `.github/workflows/auto-release-pr.yaml` opens are exempt.
- The platform reads the next two lines from this file, so they stay word for word:

Visible summary: at most four sentences of English, then at most four sentences of German, labeled `EN:` / `DE:` on their own lines.
Required summary: both `EN:` and `DE:`, in every pull request, also a Markdown-only one and a draft.

## DFX Web Wallet: permanent RP ID and frozen derivations

**Both rules below are binding and approved, and every review checks them.** The seed of a PRF
wallet exists nowhere but in the PRF output of its passkey, and that output depends on the RP ID and on every input of
the derivation. Changing either makes every wallet of an environment unreachable, on every device and in every later
client (browser extension, Android, iOS, desktop). The same rules are in the CONTRIBUTING.md of DFXswiss/packages and
DFXswiss/app.

### The WebAuthn RP ID is permanent

1. The RP IDs are `app.dfx.swiss` (`prd`), `stg-app.dfx.swiss` (`stg`) and `dev-app.dfx.swiss` (`dev`)
   (`src/config/relying-party.ts:8-13`, README.md lines 508-523; DFXswiss/packages
   `packages/wallet/src/config/environment.ts:13-27`). They never change. A passkey is bound to its RP ID for good, and
   the seed of a PRF wallet comes from the PRF output of that passkey (DFXswiss/packages
   `packages/wallet/src/derivation/v1.ts:12-48`), so a new RP ID would orphan every passkey and every wallet of its
   environment. `prd` and `stg` accept only their RP ID (`relying-party.ts:54-64`); `dev` also accepts another RP ID
   outside the DFX hosts (`:66-87`), so on `dev` its deployment setting keeps the RP ID, and that setting stays
   `dev-app.dfx.swiss`. `localhost` (`loc`, and the second relying party `PASSKEY_LOCAL_ORIGIN` of `stg` and `dev`,
   `relying-party.ts:90-130`) is for development and holds no customer wallet.
2. `dfx.swiss` is never an RP ID, and neither is any other parent of `app.dfx.swiss`: a page may request a ceremony for
   its own host or any registrable parent of it, so with `dfx.swiss` every subdomain of DFX could request the PRF output
   and derive the seed. `dev` and `loc` refuse these already (`relying-party.ts:72-83`).
3. The domain `app.dfx.swiss` is never given up, let lapse or put to another use. No code of a third party is ever
   hosted under it, and no other host that serves code lives below it (CONTRIBUTING.md of DFXswiss/app, section
   "Staging"). Its host must always be able to serve static files under `/.well-known/` with status 200, without a
   redirect and as `application/json`: later clients prove there that they belong to the RP ID (`assetlinks.json` for
   Android, `apple-app-site-association` for iOS and macOS, `webauthn` for related origins).
4. Later clients join through the same RP ID, never through a new one: a browser extension with a host permission for
   the RP ID's host, an Android app through Digital Asset Links, an iOS or macOS app through Associated Domains, another
   web origin through Related Origin Requests. Each signs in with the same passkey and derives the same seed. This
   service accepts one origin per relying party today (`relying-party.ts:54-88`; the localhost relying party of `stg`
   and `dev` aside, `:90-130`); a later client is added as a further accepted origin of the same RP ID, never as a
   second RP ID. A pull request that adds a second RP ID for an existing environment is rejected.

### Frozen derivations and formats

5. Version 1 of the following is frozen. Changing an input, a constant, an order or an encoding changes or breaks every
   wallet or every stored secret. The derivations run on the device (DFXswiss/packages, `@dfx.swiss/wallet`); this
   service stores and checks their results:

   - Seed derivation v1 (DFXswiss/packages `packages/wallet/src/derivation/v1.ts:12-24`, `:32-48`, `:75-77`): PRF input
     (`prf.eval.first`) is SHA-256 of the UTF-8 label `dfx.swiss/passkey-seed/prf/v1`; HKDF-SHA-256 over the 32-byte
     PRF output with salt `dfx.swiss/passkey-seed/hkdf/v1` and info `bip39-entropy-128` gives 16 bytes of entropy, 12
     English BIP-39 words, with the empty BIP-39 passphrase; pinned by the known-answer vectors of
     `packages/wallet/src/__tests__/fixtures/derivation-v1.json`.
   - The key of a `passkey-prf` slot (DFXswiss/packages `packages/wallet/src/encrypted-secret/encrypted-secret.ts:33-36`
     and `deriveSlotKey`): PRF input (`prf.eval.second`) is SHA-256 of `dfx.swiss/encrypted-secret/prf/v1`;
     HKDF-SHA-256 with salt `dfx.swiss/encrypted-secret/kek/v1` and info
     `passkey-prf|<wallet account id>|<credential id>`.
   - Envelope v1 (`src/encrypted-secret/encrypted-secret.format.ts:10-23`, `:126-135`, `:181-221`; on the device
     `encrypted-secret.ts`, `payloadAad` and `slotAad`): AES-256-GCM, `{ v: 1, alg: 'A256GCM', nonce, ciphertext }`,
     a 12-byte nonce and a 48-byte wrapped key, and these associated data of the payload and of a slot:

     ```text
     dfx.swiss/encrypted-secret|v1|payload|<purpose>|<wallet account>|<secret id>
     dfx.swiss/encrypted-secret|v1|slot|<purpose>|<wallet account>|<secret id>|<slot id>|<kind>|<binding>
     ```

     The binding of a `passphrase` slot is its Argon2id parameters as JSON without white space, fields in exactly the
     order `name, version, memoryKiB, iterations, parallelism, salt`, the order this service answers them in
     (`src/encrypted-secret/encrypted-secret.store.ts:77-93`); Argon2id version 19 with one lane
     (`encrypted-secret.format.ts:41-61`).

   - The payload of a password wallet's seed (DFXswiss/packages
     `packages/wallet/src/password-wallet/password-wallet.ts:91-129`): the UTF-8 JSON
     `{ t: 'wallet-seed', v: 1, mnemonic, createdAt }`, 12 English words.
   - The derivation paths (DFXswiss/packages `packages/wallet/src/derivation/bitcoin-keys.ts:12-17`, `:44-47`,
     `evm-keys.ts:9-13`, `keyring.ts:99-103`, `spark-keys.ts:10`): Bitcoin BIP-84 `m/84'/0'/0'` on mainnet
     (`m/84'/1'/0'` on testnet4 and regtest) with receive chain 0 and change chain 1; EVM `m/44'/60'/0'/0/i`; the Spark
     identity `m/8797555'/1'/0'`. The descriptors and xpubs this service stores follow them.

6. Every input of a derivation, a key or an associated data is a constant that is the same on every platform, or an
   input of the user (the PRF output, the password) or an id this service stores (wallet account, credential, secret
   and slot ids, the Argon2id parameters). Nothing specific to an origin, a host, a browser, an operating system, a
   device or an app build enters it: no origin or RP ID text, user agent, client data, authenticator data, credential
   public key, device id or local setting. This service never answers such a value as an input of a derivation.
7. A change comes only as a new version beside the old one: new labels (`.../v2`), a new `v` of the envelope or of the
   payload, a new path added beside the old ones, each with known-answer vectors of its own. Old versions stay readable
   forever: this service keeps accepting and answering v1, never deletes or rewrites a stored payload or slot to move it
   to a new version, and a new version is a new value of `v` or of the slot `kind`, never a new meaning of an old one. A
   PRF wallet of v1 stays on v1; moving it would need a new seed and a transfer of its coins, which only the owner
   decides.
8. A new `passphrase` slot asks for at most 256 MiB of Argon2id memory (`MAX_KDF_MEMORY_KIB`,
   `encrypted-secret.format.ts:41-61`; README.md, section "Password wallet"), because phones and browser extensions run
   Argon2id in one JavaScript thread and must unlock what a desktop set up. The ceiling applies to every slot a route is
   sent, never to a stored slot: a slot stored under the former ceiling of 1 GiB is answered as stored, and until the
   next password change a further secret under its parameters is refused (400 `EncryptedSecretInvalid`). Raising the
   ceiling needs the owner's decision.
9. A pull request that changes anything listed in 5 to 8 other than by a new version beside it is rejected; reviews
   report it as a defect.

## Test and review protocol

The protocol is defined in the A38 method, section
[Test and review protocol](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#test-and-review-protocol).
This repository's row of its table:

- Light checks of a feature pull request: `Wallet API CI` (`wallet-api-ci.yml`: Format, Lint, Build, Test, Result lists).
- Mandatory before every merge into `main`: a current green result of every heavy test run (section "Heavy test runs").
  The CI judges the rows and starts no heavy run.
- Stage 3 enforced by: the required status `release gate` (below), once an admin requires it on `main`; until then
  the person who merges checks the same conditions on the head.

Stage 1, feature pull request into `develop`: after the Review 1 record of the head the Hub of agent.dfx.swiss
dispatches `Wallet API CI`,
whose job Test runs `npm test`, every `*.spec.ts` file of the repository. There is no selection of touched tests, so no
touched light test can be left out and nothing can fail open; a changed path, a deleted file or a change of the test
configuration all run the whole light suite. The heavy tests: section
"Heavy test runs".

Stage 2, release pull request `develop` -> `staging`: the light checks only, from the push run of its head commit (the
tip of `develop`; section "Default CI budget"). No review record. On `develop` the check `Result lists` judges
every row of both lists, so a red, missing or outdated row that is not ignored holds this release as well (section "The
result of the light checks").

Stage 3, release pull request `staging` -> `main`: before every merge, on exactly its head,

1. the light checks of `Wallet API CI` succeeded;
2. every row of `docs/test-results.csv` is green and current (section "Heavy test runs");
3. the release review, one review run of the diff from `main` to the head, is posted on the release pull request
   without the A38 review marker (so it is no Review 1 or Review 2 comment), names the head and reports no defect;
4. the Cloudflare security review of the range from `main` to the head passed (procedure and pass criterion: the
   protocol above);
5. every row of `docs/response-times.csv` is renewed (section "Affected tests and response times").

A new head needs 1, 3 and 4 again (the security review only for the added commits); 2 and 5 are judged on its files. The
release into `staging` judges the lists of 2 and 5 by the same scripts (stage 2).

Joint tests with the app: a dependency between two repositories goes one way only. DFXswiss/app starts this service, the
backend and front-api in its joint tests (the full-stack E2E), so it depends on them, and DFXswiss/app alone judges the
results, at its own releases. No check and no release of this repository reads anything of DFXswiss/app. So this
repository can be released without a fresh joint run.

`.github/workflows/release-gate-main.yml` (workflow "release gate") is an ordinary check of the release pull request:
it judges when that pull request is opened, reopened or gets a commit, and when a person re-runs it. Nothing else starts
it. It posts on the head one commit status per item and the overall status `release gate`. No check, status, job or
workflow name of the gate contains the protocol's name. The items and their contexts:

| Context                                     | Item                                     |
| ------------------------------------------- | ---------------------------------------- |
| `release gate / light checks`               | 1: `Wallet API CI`                       |
| `release gate / heavy test runs`            | 2: `docs/test-results.csv`               |
| `release gate / release review`             | 3: the release-review record             |
| `release gate / Cloudflare security review` | 4: the cloudflare-security-review record |
| `release gate / response times`             | 5: `docs/response-times.csv`             |

Each item is `pending` while it is not started ("not started - start by hand: gh workflow run <file> --ref staging"),
still runs ("running (attempt N)") or has no record yet; `success` when its run and job succeeded, its rows hold or its
record passes;
`failure` when its newest run ended `failure`, `cancelled`, `timed_out`, `skipped` or with a job that did not succeed
("failed: <conclusion>; start a new run by hand"), when a record fails or is blocked, or when a read fails. The target
URL of a workflow item is the run that decides it. `release gate` is `success` only when every item is `success`,
`failure` when any item is `failure`, and `pending` otherwise. Nothing that is only not started or still running is a
failure. The judgement is `scripts/release-gate-main.sh`:

- 1: the newest run of the workflow at the head SHA decides. No run is left out, whatever its state. GitHub
  lists only the latest attempt of a run, so a re-run hides the conclusion before it: a newer run that is queued or in
  progress, also a re-run of a failed run, keeps the item `pending` until it completes, and a newest run that ended
  cancelled or skipped is a `failure`, in any attempt (the jobs of a run run independently, so one may have failed
  before the cancel). Neither re-running nor cancelling a failed run lets an older success count; a run cancelled by
  the concurrency group always has a newer run that decides. A new run started by hand lifts it. The item needs
  the run's `success`, which every job of it decides, and by name that of Format, Lint, Build and Test. Only runs of this repository (`head_repository`) count, and only
  `push` (the push to `staging`) and `workflow_dispatch` runs. A `pull_request` run at the same head SHA runs the
  workflow file of its merge commit (the base's) and never counts, also when it is newer and green.
- 3 and 4: a release record in a comment on the pull request. One line per record:

  ```text
  <!-- A38-RELEASE-RECORD:v1 {"kind":"release-review","head":"<40-hex head SHA>","result":"pass"} -->
  ```

  `kind` is `release-review` or `cloudflare-security-review`. `result` is `pass` or `fail`. A record counts only for
  the head it names, and only when its comment is by a GitHub user (`user.type` `User`, no bot) whose login is listed
  in the Actions repository variable `A38_RELEASE_RECORDERS` and whose permission on this repository is admin,
  maintain or write. The variable holds a JSON array of logins (`["login-a", "login-b"]`) or logins separated by
  commas; it is unset today. Unset, empty or malformed (one entry that is no GitHub login is enough) lets no record
  count. Only an admin can change a repository variable; no file counts, on any branch, since `develop` can be changed
  by pull requests of agents. The agent accounts of the platform are users with write access, so write access alone is
  not enough.

  An exact record has `kind` `release-review` or `cloudflare-security-review`, `result` `pass` or `fail` and `head` of
  40 lower-case hex digits; any other value makes the comment malformed. The gate reads only the comments of listed
  recorders, and only known words, numbers and logins leave its parser, so no text of a comment reaches the log or a
  status.

  Per kind, each listed recorder's newest entry counts (by comment id, which rises with time). An entry is either a
  clean record of the head (`pass` or `fail`, in a comment never edited and not posted through an app), or a tainted
  comment of that recorder, which counts as blocked for both kinds whatever it says now: a comment that was edited,
  posted through a GitHub App (`performed_via_github_app` set), or holds a record marker that is not an exact record
  (every marker occurrence must be one exact record; "malformed"). The API shows only the new text of an edited
  comment, so an edited `fail` must not vanish. The kind passes only when no recorder's newest entry is a `fail` or
  blocked, and at least one is a `pass`. A recorder lifts their own `fail` or block with a newer clean record ("edited
  record - post a new record comment", "malformed record - post a new record comment"); another recorder's `pass`
  never overrides it. The records of a tainted comment never count, and the comments of anyone not listed count for
  nothing, so a stranger cannot block a release. A permission lookup of a recorder that fails otherwise than with
  exactly HTTP 404 (gh's `(HTTP 404)`, never a 404 elsewhere in an error) decides nothing: that kind fails, and no
  older record counts in its place. No record of a kind yet is `pending`; a `fail`, a block, a failed lookup or a
  recorder list that lets no record count is a `failure`. The release review and the security review put their record
  into their own comment.

  Residuals of 3 and 4: a token that may write issues (for example a workflow's `GITHUB_TOKEN` with `issues: write`, or a person
  with triage, maintain or admin) can delete a recorder's `fail` comment; the deletion leaves no trace in the comments,
  so any `pass` counts again. Deleted comments are visible only in the audit log. An account with write access can
  likewise delete a failed workflow run (of the light checks), so an older successful run of the same
  head counts again (re-running or cancelling the failed run does not: while it runs the item is `pending`, after a
  cancel it is a `failure`). The gate judges at the moment of its run, so a later `fail`, a deleted record or a failed
  re-run changes a `success` only with the next run of the gate. An edit within the same second as the comment's
  creation is invisible (`updated_at` equals `created_at`).

- 2 and 5: `scripts/heavy-runs/check.js` and `scripts/response-times/check.js` of the default branch read the two lists,
  the definition of the runs, the test files and `src/` at the head SHA as files (no code of the head runs). A red
  result, or a head the gate cannot read, is a `failure`; the items are never `pending`. Their text names how
  many rows are ignored and when the first of them counts again. The 72 hours and `ignored_until` are judged at the
  moment of the run. A head whose `docs/response-times.csv` has only the columns before `max_ms` is judged with the default
  maximum for every row, and the report says so. The reports are in the log of the run. The 100 % coverage thresholds of the Sync and Spark
  tests count through the rows `sync coverage` and `spark coverage`.

The gate starts nothing: no light check, no re-run. Its one job, `verdict`, runs on the release pull
request's own `pull_request` events into `main` (opened, synchronize, reopened) and is skipped for every other pull
request. It has no schedule and follows no other run and no comment (decision of the owner, 2026-12-26: the release check
runs when a commit is pushed, as every other check does).

What this asks of a person: the light checks of the push, the release review and the Cloudflare
security review end or are recorded after the push, so the run of the push is normally `pending`. Once they are there,
whoever merges re-runs the newest run of the gate (Re-run jobs on the pull request). The same holds when a run fell away, or
when a row was renewed or a record changed after a run.

A run judges the head of its pull request from the current state, posts the statuses there and then ends: it fails on a
`failure` and succeeds when `release gate` holds. While the gate is `pending` it ends normally as well, at once and
without a wait, and its log names the open items: no check failed, so the pull request shows no red one. A green job is
therefore no verdict. The verdict is the commit status `release gate`, which stays `pending` until every item holds, and
of the gate only that status may be required on `main`: never the job `verdict`, and never a ruleset "Require workflows
to pass" with this file, which would let a pending head through. The runs of every release pull request share one concurrency group, so they
post in order: a run in progress is never cancelled, and the newest waiting run decides. A run whose pull request is
closed or has another head by now fails before it posts anything, so its re-run never replaces a newer status. A status description is at most 140 printable ASCII characters. The open pull requests into
`main` at that head come from the API (a status belongs to the commit, so the worst state of them counts), so a re-run judges the state of its own moment.

A pull request cannot change what judges it: the job checks out only the default branch and runs its script, reads the
head through the API as data and runs no pull request code. The workflow file itself is the one of the pull request's
merge commit, whose head can only be `staging`, where every change was reviewed.

Limits:

- Forged statuses: any account that can push a branch of this repository can add a workflow that
  posts a status `release gate` with the source GitHub Actions, the same source as the gate's; requiring the
  status with the expected source "GitHub Actions" does not tell them apart, and as long as the gate posts from
  that source, no setting of `main` does:
  - What is given up: a job that never ended green while the gate was `pending` could be required through the ruleset
    "Require workflows to pass", pinned to this file, and a workflow of a branch could not stand in for that run. Now
    the job ends green while the gate is `pending`, so such a rule would let a pending head merge and must not be used.
    An admin removes it where it is set. The gain is that a red run of the gate always has a cause to look at: a real
    failure, a closed pull request, a moved head or a run that could not judge or post.
  - What stays: the required status keeps every head out of `main` on which the gate is `pending`, failed or never ran,
    as long as nobody forges it. A real failure also turns the job red.
  - What stands against a forged status is the person who merges. Right before the merge they re-run the newest run of
    `release-gate-main.yml` on the release pull request, which posts the real state over a forged one, and read in its
    log that the release gate holds on exactly this head. The green mark of that run proves nothing, and neither does
    the link of a status, which is free text of whoever posts it.
- The run of the gate:
  - Release pull requests are exempt from the Review 1 hold (section "CI start rule", point 5), so this run is allowed
    before any review; no other pull request gets it.
  - There may be no run at all. The release pull request is opened by `auto-release-pr.yaml` with
    `GITHUB_TOKEN`, and GitHub starts no workflow for an event that `GITHUB_TOKEN` caused, also not for a push made with
    it: the first head of a release pull request, and every head the bot pushed, has no `pull_request` run of the
    gate, so no status `release gate`, and nothing to re-run. A person then first creates an event on the current head:
    close the pull request and reopen it (event `reopened`), or bring a new head to `staging` themselves (event `synchronize`).
    Only `opened`, `synchronize` and `reopened` start the gate. Once the
    records are in, the person re-runs that run, or closes and reopens the pull request once more.
  - A release pull request `staging` -> `main` that was closed after the event, or whose head moved after the event,
    fails the job and gets no status from it.
  - For every other pull request into `main` (another head branch, a fork) the job is skipped by its condition, which
    GitHub counts as passed. That is one more reason never to require the job or its workflow. The gate posts no status
    on such a head, so the required status is missing and blocks the merge, and `release-pr-status.yml` posts
    `Release source branch` and `Release PR from the bot` as failing there. A pull request whose head is the very
    commit of the release head shares the statuses of that commit. All of these statuses can be forged like every
    status.
  - The run is a snapshot, and so is the status it posted. A later `fail` or blocked record, a deleted record, or a row
    that grew too old changes neither. The person who merges re-runs the gate after any later record or run, and when
    the last run is no longer recent.
  - The script is the default branch's: a change of it on `develop` changes the verdict at once, so a change of
    `release-gate-main.yml` or of `scripts/release-gate-main.sh` needs a person's review, as every workflow change does.
  - Before the gate's first status on a new head the required status is missing, which blocks the merge as well.
  - The workflow file is the one of `staging`, so a change of it acts on the release pull request only once `develop` is
    brought to `staging`. Until then the older file runs with the newer script.
- Until an admin requires `release gate` on `main`, the status is information only. The former status
  `Release gate (main)` is no longer posted; an admin replaces it by `release gate` in the branch rule of `main` in the
  same step, so the rule never requires a status nobody posts (that would block every merge into `main`, never open
  one).

Where two rules meet (each read so that both hold):

- Section "Heavy test runs" (no heavy check runs in the CI) and this gate: on `main` the gate's status is required, not
  a heavy suite; the gate reads the results of the heavy test runs and starts none.
- The paragraph on A38 ("the bot-opened release pull requests get no review records"): the release review and the release
  records are comments people write by hand and no review records, so the Hub of agent.dfx.swiss ignores them for A38.
- Section "CI start rule", item 1 (no run before Review 1): the gate takes a runner on a pull request only for the
  release pull request `staging` -> `main` (the exception of point 5, like its signals; its light checks are the push
  run of its head commit); it builds and tests nothing.

## CI start rule

That no check starts before Review 1 is defined in the A38 method, chapter
[Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks).
In the workflows of this repository it means:

1. The control and signal workflows count as well (`Release source branch`, `Release PR author`,
   `Release pull request status`, or any later scanner, review bot, notice or canceller). The review process
   itself takes no runner of this repository: the Hub of agent.dfx.swiss reads the review records and judges them with
   its check run `agent/approval` (section "No run on a comment").
   Whether a review stays valid at a later head is decided only by
   [the central rule of DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#review-records). The
   light checks must be green at every head, and what this file asks for beside the reviews stays. That a row of the two
   lists stays renewed when the branch takes `develop` in is defined in the A38 method, chapter
   [Tests, result lists and coverage](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#tests-result-lists-and-coverage).
   The checks of `docs/test-results.csv` and `docs/response-times.csv` here count such a row only until the branch
   touches the run or the endpoint again, and its own red test result stays red. Which row a merge of `develop` may keep
   is defined in the central rule.
2. The light checks are the jobs of `.github/workflows/wallet-api-ci.yml`, for a draft as well; the label `ci` is no
   condition.
3. No heavy check runs in the CI, neither by itself nor by hand (section "Heavy test runs"). The heavy suites run outside
   it. The nightly measuring run of agent.dfx.swiss (ADR-2852 of DFXswiss/agent) renews the rows of
   `docs/test-results.csv` for the head of `develop` in test VMs of the platform, never on a runner of GitHub and never
   for a pull request.
4. A newer commit cancels everything of the older one at once (the light runs of its branch). The deploy
   workflows keep their serialization: a run in progress is never cancelled, and a newer run replaces a waiting one of
   the same group. This does not hold in the cases that section "Limits of the
   cancellers" lists: the close of a conflicted pull request, a newer commit that leaves a release pull request
   conflicted, a skip instruction (the `[skip ci]` markers or the trailer `skip-checks: true`) in a push or in the head
   commit of a pull request, and a branch created before this rule until `develop` is merged into it once.
5. The exception that workflows of this repository start: the release pull requests that `auto-release-pr.yaml` opens
   (`develop` -> `staging` and `staging` -> `main`, head branch in this repository, opened by `github-actions[bot]`).
   They get no review records (section "Merging"), so they keep their light checks automatically, draft or not, and
   the signals of their status (below). For the other exceptions of the A38 method the Hub starts the light checks
   (section "The Hub starts the light checks").

What a Review 1 record is and when it counts is defined in the A38 method, section
[Review records](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#review-records). No workflow of this
repository reads a review from a comment.

### Default CI budget

The budget is defined in the A38 method, chapter
[Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks).
`test/ci-budget.spec.ts` checks it here as 600 runner-seconds.

How to count a change, job by job, and the measured pushes of `develop`, `staging` and `main`:
[docs/ci-runner-budget.md](docs/ci-runner-budget.md).

What one change starts by default (a person starts every `workflow_dispatch`; the nightly measuring run, which belongs to no
change, runs on no runner of GitHub; the sweep of `release-pr-status.yml` on `schedule` belongs to no change):

- Push to `develop`: the light checks, the DEV deploy, `auto-release-pr.yaml`; on the release pull request into
  `staging` its two signals (`Release PR author`, `Release source branch`), and as follow-up `release-pr-status.yml`.
  A push that changes `docker/breez-lnurl/` or `breez-lnurl-image.yml` also starts that workflow. Once its job
  `build` has started, failures included, that run is the one exception to the 600 runner-seconds; a run that ends in
  `check` or `key` counts.
- Push to `staging`: the light checks, the STG deploy, `auto-release-pr.yaml`; on the release pull request into
  `main` its two signals and the run of `release-gate-main.yml`, and as follow-up `release-pr-status.yml`.
- Push to `main`: the light checks, the PRD deploy, `ensure-branches.yml`.
- A pull request into `develop`: nothing before Review 1 (the cancellers skip their jobs); per reviewed head the light
  checks the Hub dispatches. Two kinds of pull request get them without a review (section "The Hub starts the light
  checks").

A release pull request takes the push run of its head commit as its light checks; the light workflow has no
`pull_request` trigger. Before that, every release head ran the four light jobs twice on the same tree, and the
recorded changes of `develop` (611 to 717 runner-seconds) and `staging` (677 and 857) broke the budget. Without the
runs that no workflow starts any more (the second light run and the follow-ups its completion started, the runs
of the gate, the guard and `a38 pr event`, which the Hub replaced, and the runs of the release gate that a completed
workflow started), the recorded runs of the same changes add up to
`develop` 353 to 419, `staging` 481 and 329 and `main` 338 runner-seconds, and a reviewed head of a feature branch to 279 (`test/ci-budget.fixtures.ts` names every run, the method and
what was not read per run; `test/ci-budget.spec.ts` checks the budget, the boundary and that the workflows still
match). [docs/ci-runner-budget.md](docs/ci-runner-budget.md) measures job by job the first push without the light `pull_request` run, `develop` 229ada7 (357 s counted, blocked while the runs of #229 are held), and `staging` 7dbbb2e (584 s), a push from before #219 reached `staging` whose chain adds up to 325 s without its rollout-only light run and the removed runs of the release gate. These are
measurements of single runs, no hard maximum: the light job Test alone took 130 to 212 s in them.

### The Hub starts the light checks

The Hub of agent.dfx.swiss (its flow) starts the light checks after Review 1; no workflow of this repository does
(ADR-871 of DFXswiss/agent, phase 3). Without a review it starts them for the pull request of a measuring run and for one
that no task leads, as the A38 method says in the chapter
[Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks).
For every other pull request: when it stored the Review 1 record of the head without a merge blocker, it
checks that the pull request is open,
that its head branch is in this repository, that its base is exactly `develop` (a release pull request takes the push run of
its head commit, any other base gets none), that its head branch is none of `develop`, `staging` and `main` in any letter
case (a back-merge into `develop`: its close is keyed by its number and would not cancel a dispatch run of that branch,
and a case variant such as `Develop` would join the push group of `develop`); the label `ci` is no condition, also on a
draft. Then it dispatches every light workflow on the head branch with the inputs `pr` and `head`:

```sh
gh workflow run wallet-api-ci.yml --ref <head branch> -f pr=<number> -f head=<head SHA>
```

The Hub dispatches exactly the workflows that `lifecycle.light_workflows` of `.github/pr-guard.json` lists,
`.github/workflows/wallet-api-ci.yml` and no other, and passes exactly the inputs each declares among `pr`, `head` and
`base`. A person with write access may still start them by hand with the `gh workflow run` command above.

Every light job starts with the step "Check the dispatched head", before any checkout. On a dispatch, when `head` is no
longer the head of the branch (`inputs.head != github.sha`, a commit pushed between the Hub's check and the dispatch),
it fails with "The branch moved after the gate's check; the new head needs its own dispatch." On a `pull_request` run it
compares, in bash and so with letter case, the pair of head and base branch (`develop` -> `staging` or `staging` ->
`main`) and the head repository with this repository, and fails for anything else: the job condition compares these
names without letter case, as GitHub's expressions do. The job never ends skipped there, because a skipped required
check counts as passed: the race fails closed. It costs a few seconds of a runner, only in that race. The step has
exactly the keys `name`, `env` and `run` (the comparison is in its script), so nothing can let it pass: no `if`, `continue-on-error` (also not as an expression),
`shell`, `timeout-minutes` or `working-directory`; no light job has `continue-on-error`, and neither a light job nor the
light workflow sets `defaults`, whose shell would replace the step's, or a workflow `env`. Each light job has only the
pinned keys (no `needs`, `container`, `services` or `strategy`), its pinned `runs-on`, its pinned `env` exactly (a
`BASH_ENV` would run code before the check) and exactly the pinned actions. No later step of a light job may run after the failed check, and
the test decides this without evaluating anything, whatever the event: in a later step's `if:` (the `${{ }}` wrapper
removed, function names in any letter case), a condition without a status function is allowed, because GitHub reads it
as `success() && ...`; with a status function only exactly `success()` or a top-level
conjunction that starts with `success() &&` (also `success() && (...)`) is allowed. Everything else is refused, such as
`always()`, `Always()`, `failure()`, `cancelled()` (it runs after the failed check when the run is cancelled),
`!success()`, `always() == 1` or `always() && 1 == '1'`, unless the step is an exactly pinned one; the only such step is
the last one of each light job, which posts the result of a dispatched run and names no code of the head. A condition that still holds `${{` or `}}` after removing one outer
`${{ }}` around the whole value is refused in every case, also inside quotes: GitHub splits such a value into a
`format(...)` of its parts and drops the implicit `success() &&`, so `success() && '${{ always() }}'` would run after
the failed check.

### The result of the light checks

The light checks run on the head of every pull request into `develop` that the Hub dispatches (section "The Hub starts the
light checks" names the few it does not, such as those from a fork) and again on `develop` after every merge, so a red one
is seen there and never first on a release pull request.

| Head                                               | Run                 | Result GitHub counts                                                         |
| -------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------- |
| pull request into `develop`                        | dispatch by the Hub | commit statuses `Wallet API CI / <check> (workflow_dispatch)`, one per check |
| `develop`, the release pull request into `staging` | push to `develop`   | check runs `Format`, `Lint`, `Build`, `Test`, `Result lists`                 |
| `staging`, the release pull request into `main`    | push to `staging`   | check runs `Format`, `Lint`, `Build`, `Test`, `Result lists`                 |

- GitHub does not count the check runs of a `workflow_dispatch` run on a pull request. So each light job of a dispatched
  run posts a commit status on the head: `pending` right after its head check, `success`, `failure` or, when it was
  cancelled, `error` in its last step. A job that was cancelled before it started posts nothing: the head has no status
  then, or keeps the one of an earlier run of the same head. No status and `pending` are not green, and after a
  cancelled run the link of the status tells which run it is from. A push run posts no status, because its check runs count.
- The check `Result lists` judges the two lists, by the scripts of the release gate: on a pull request the rows the
  change touches, on `develop` every row. A red, missing or outdated row that is not ignored turns it red on `develop`.
  Renew it as sections "Affected tests and response times" and "Heavy test runs" say. On `staging` and `main` the release
  gate judges both lists.
- On a pull request the rows of the heavy runs never turn `Result lists` red: it posts their verdict as the commit
  status `heavy test rows`, `failure` while a touched run has no renewed green row. It fails when it cannot judge
  the list or post that status, so green light checks always come with it.
- The workflow's token may post commit statuses in every light job. Of the steps that run a
  command only the pinned status steps are given it: two in each job, and in `Result lists` the one of `heavy test rows`. The pinned actions `actions/checkout` and `actions/setup-node`
  receive it through the default of their input `token`; the checkout does not keep it (`persist-credentials: false`).

A newer push to `develop` cancels the light run of the older commit, which then keeps cancelled checks; the run of the
newest commit judges the content of both. Only the result of the current head counts. When the push run of that head was
cancelled or failed for a reason outside the code (a runner, the network), re-run it:

```sh
head=$(gh api repos/DFXswiss/wallet-api/git/ref/heads/develop --jq .object.sha)
gh run list --workflow wallet-api-ci.yml --event push --commit "$head"
gh run rerun <run id>
```

The re-run renews the check runs that the release pull request counts. A dispatch on `develop`
(`gh workflow run wallet-api-ci.yml --ref develop -f pr=<release pull request> -f head="$head"`) runs the same checks and
posts the commit statuses, but it renews no counted check run and cancels a push run in progress; use it only when the
head has no push run to re-run. A renewed row is a new commit on `develop` and gets a push run of its own.

### How CI starts

- Give the Review 1 record for the head. That is all for a pull request that is not a draft.
- On a draft the Review 1 record starts the light checks as on any other pull request; the label `ci` is no condition
  and starts nothing. There is no trigger on the label (a
  `labeled` trigger would take a runner when the label comes before Review 1).
- Old branches: a branch created before this rule carries the old light workflow, whose `workflow_dispatch` has no
  inputs `pr` and `head`, so it cannot take the Hub's dispatch and carries no head check.
- Required checks on old branches: until the remedy, no light run is dispatched for such a branch. Check runs belong
  to the commit, not to the pull request, so a check run of the same commit from another run may still show on it;
  only a run dispatched by the Hub or started by a person for that head counts. The remedy for every old branch is
  to merge `develop` into it once (it then carries the current workflows); whether its new head needs a new Review 1,
  the central rule decides (item 1).

- A person can start the light checks of a branch of this repository directly:

  ```sh
  gh workflow run wallet-api-ci.yml --ref <branch> -f pr=<number> -f head=$(git rev-parse origin/<branch>)
  ```

  With a `head` that is not the branch's head every job fails in its first step.

- Pull requests from forks: a fork's branch cannot be dispatched in this repository, so the Hub dispatches nothing for
  them, and a fork pull request into `develop` has no run of its own. Never push a fork's head to a
  branch of this repository and dispatch it: its workflows and scripts would run with this repository's token and
  secrets. Instead, a person with write access takes the change into a branch of this repository by a new commit, only
  after a review confirmed that no `.github/` change and no workflow or script change of the fork is taken over
  unreviewed; that branch's own pull request then follows this rule.
- Release pull requests (`develop` -> `staging`, `staging` -> `main`, opened by the release automation) are the
  exception of point 5: their light checks are the push run of their head commit, the tip of `develop` or `staging`,
  draft or not; they have no `pull_request` run of the light workflow (section "Default CI budget"), the Hub
  dispatches nothing for them (its base is not `develop`).

### Where the workflows run from

GitHub reads a workflow from a different commit per event, and this decides which version of a file acts:

- The release status (`workflow_run`, `schedule` and its manual start) runs from the default branch (`develop`): a
  change takes effect once it is merged there, and a pull request cannot change it for its own runs. The release gate
  of `main` takes its script from the default branch as well.
- A dispatched light run runs the light workflow of the ref the dispatch names, the head branch of the pull request.
- The cancellers run from the commit of their event: on a push, the pushed commit; on a closed pull request, the
  pull request's last merge commit.
- A release pull request's own `pull_request` runs (its signals and the release gate) read its merge commit; its light
  checks are the push run of its head commit and read that commit.

### Limits of the rule for changes to workflow files

A pull request's own changes to workflow files take effect before Review 1: a commit that adds or changes a workflow
with a `push` or `pull_request` trigger can start a runner on its own push, before any review. The claim that a
dispatch whose head moved fails in its first step holds only while the tip of the branch keeps that first step: a
dispatch runs the workflow file of the branch's new tip. Changes to workflow files therefore need a person's review.

### No run on a comment

No workflow runs a job for a comment on a pull request, also not for a release record: the release gate of `main` reads
the records when it runs (section "Test and review protocol"). The Hub of agent.dfx.swiss reads the records of the review
process (the review records and the `local_ci` record) itself, judges A38 with its check run `agent/approval` and
dispatches the light checks after Review 1.

### What runs when

Light checks (`.github/workflows/wallet-api-ci.yml`): Format, Lint, Build and Test, the required checks, and Result
lists. They need no service, database, browser or Docker build. In the changes recorded in
`test/ci-budget.fixtures.ts`, from before Result lists was a job of its own, one light run
took 218 to 296 runner-seconds for its four jobs, Test alone 130 to 201 s (212 s in the push of develop 229ada7); Format, Lint and Build stay under a minute
each. They start on `workflow_dispatch` (by the Hub of agent.dfx.swiss or a person, inputs `pr`
and `head`) and on a push to `develop`, `staging` or `main`. They have no `pull_request` trigger: a release pull
request takes the push run of its head commit, which puts the four checks on exactly that commit (section "Default CI
budget"). There is no `labeled` and
no `ready_for_review` trigger: neither a label nor leaving draft starts CI. The concurrency group is
`light-wallet-api-ci-<branch>` with `cancel-in-progress: true`; its key for a `pull_request` event,
`light-wallet-api-ci-release-pr:<number>` (no branch name can hold the colon, so the two never collide), stays with
the job condition as a guard, and no trigger of the light workflow uses it.

Before Review 1 no CI runs on a pull request (but for the light checks of the two kinds that section "The Hub starts the
light checks" names), and no run on an A38 comment either. What still
runs then is no pull request run: the pushes to `develop`,
`staging` and `main` (light checks, deploys, release automation; light checks 2 to 7 minutes of wall time in the recent push runs, a deploy of the API within 9
minutes, the release automation within 8; `breez-lnurl-image.yml` takes longer when it builds, see its limits in
"Heavy test runs"), the status
sweep every 10 minutes (up to 3 minutes). A push to a branch, and the close of a pull request, starts the cancellers,
whose jobs are skipped and take no runner; so does a `pull_request` event of the release gate for any pull request but the
release pull request into `main`.

Canceller: `cancel-light-wallet-api-ci.yml` runs on every push to a branch other than `develop`, `staging` and `main`
(their push runs share the group of their branch and cancel each other), and on every closed pull request
(`pull_request` with the type `closed`). It joins the concurrency group of the light workflow for that branch
(`light-wallet-api-ci-<branch>`) with `cancel-in-progress: true`, so GitHub cancels the run of the older commit, or every
light run of a closed pull request's head branch, at
once. A closed pull request is keyed by its head branch only when the Hub could have dispatched for it: head in this
repository, base `develop`, head none of `develop`, `staging` and `main`. Every other closed pull request (a release
pull request, a fork's, one whose head is a long-lived branch, one into another base) is keyed by its number,
`release-pr:<number>`, with a `:` separator that no branch name can hold: the light workflow keeps that key for a `pull_request` event as
a guard, but no trigger of it starts such a run, so such a close cancels nothing, and it never cancels a push run of a
long-lived branch or a dispatch run of a branch.
Its only job is skipped by `if: false` and takes no runner. Its job name is no required check name: a skipped
job reports success, and under a required name it would count as a passed check.

Limits of the cancellers:

- GitHub starts no `pull_request` run for a pull request with a merge conflict, so the close of a conflicted pull
  request cancels nothing; its dispatched runs end by themselves within their time limits.
- A newer commit that leaves a release pull request conflicted starts no `pull_request` run, so the older run ends by
  itself within its time limits; its check runs stay on the old head. That holds for the signal runs of the release
  pull request; its light checks are the push runs of `develop` or `staging`, which share the group of their branch, so
  the next push cancels the older one whether or not the release pull request is conflicted.
- Skip instructions must not be used: the markers `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` and
  `[actions skip]` in a commit message, and the commit trailer `skip-checks: true` or `skip-checks:true` (GitHub,
  "Skipping workflow runs"). A skip instruction in a push skips the cancellers of that push, and the run of the older
  commit goes on. One in the HEAD commit of a pull request also skips its `pull_request` runs, the close canceller
  included, so closing such a pull request cancels nothing.
- A branch created before this rule carries no cancellers and the old group names until `develop` is merged into it
  once. Until then a newer commit or the close of its pull request cancels no run started by hand on that branch (the
  Hub dispatches nothing for it).
- GitHub compares concurrency group names without letter case. So no two branches may differ only in letter case, and
  no branch may be a case variant of `develop`, `staging` or `main`: they would share a group and cancel each other's
  runs.

A skipped light check is never green, although GitHub reports a skipped job as success and counts it as passing for a
required check. The light workflow has no `pull_request` trigger, so no pull request gets a skipped light run of its
own; a pull request into `staging` or `main` that is no release pull request (below) has no light run at all. A
dispatched run whose `head` is no longer the head of the branch never ends skipped: its jobs fail in their first step
(above), and the commit that moved the branch gets its real run from its own dispatch. A pull request whose newest
light checks are skipped or failed gets a real `success` run before it is merged; the Hub requires `success` as well.

A pull request into `staging` or `main` that is no release pull request cannot pass on skipped runs. It has no light
run of its own (its head carries the four checks only when that commit was pushed as the tip of `develop`, `staging`
or `main`, and then real ones) and its signal jobs are skipped, but the branch rules of `staging` and `main` require the commit statuses
`Release source branch` and `Release PR from the bot`, which only `release-pr-status.yml` posts. No job of any workflow
carries one of those two names (the signal jobs are `Release source branch signal` and `Release PR author signal`, the
status job `Post release pull request statuses`; the test refuses a job with such a name), so no skipped check run can
stand in for them: GitHub matches a required check by its name, and until the sweep (at most 10 minutes, plus up to 6
minutes of waiting and running) posts the failing status, the required status is missing and blocks the merge as well.
There is no window in which such a pull request passes.

On a pull request into `develop` the order is: Review 1 (draft or not, without the label `ci`), the Hub's
dispatch, the light checks. Which reviews it needs before it leaves draft is in section "Which reviews a pull request
needs"; leaving draft starts no run.

A pull request held Ready without a real light run of its head (no Review 1 for that head yet) is not merged. Check
runs belong to the commit, not to the pull request: for an ordinary pull request only a run dispatched by the Hub or
started by a person for that head counts, never a check run of the same commit from another run.

Case variants of the release branches: GitHub's expressions compare without letter case, so the job conditions of the
release-only jobs (`release-pr-author.yml`, `release-source-branch.yml`; the light jobs keep the
same condition for a `pull_request` event, which no trigger of theirs starts) also match a same-repo head such as
`Develop` into `staging`. Each of these jobs therefore
starts with a step that compares head, base and head repository exactly in bash ("Check the dispatched head" in the
light jobs, "Check the release pull request" in the signal jobs) and fails for anything but `develop` -> `staging` or
`staging` -> `main` of this repository, before any checkout. Such a run ends failed, and `release-pr-status.yml`
follows only successful `pull_request` runs, so it starts no status run. A case-variant head costs
only the seconds of the failing first steps.

The heavy suites run as `npm run check:architecture`, `npm run test:sync` and `npm run test:spark` against a Postgres
database (docs/architecture-rule.md, docs/sync-service.md), always outside the CI.

Before a heavy run is started, its newest result without the change is checked. If that is red, the run starts only when
the fixes for its failures are in the exact commit to be tested: a fix merged into `develop` that the branch does not
contain is no fix, and neither is an open draft. Otherwise it does not start; the fixes go into the branch first. A run
whose red result is known in advance proves nothing.

Release pull requests are opened as drafts by `auto-release-pr.yaml` as `github-actions[bot]`. Their light checks are
the push run of `wallet-api-ci.yml` of the head branch (`develop` or `staging`) on the head commit, draft or not (no
label needed): check runs belong to the commit, so Format, Lint, Build and Test of that run are the required checks of
the release pull request, and the release gate of `main` reads exactly that push run (above). Until the default CI
budget they also had a `pull_request` run of the same tree, which doubled the runner time of every release head.

Held runs: GitHub holds the `pull_request` runs of a pull request from a fork and, at times, the signal runs
of the release pull requests for approval. Until the Hub releases held runs itself (`release_held_runs`,
ADR-871 of DFXswiss/agent, phase 2), a maintainer with write access approves them ("Approve workflows to
run"), for a fork's pull request only after its review records exist.

### Every workflow

| Workflow                                                                  | On a pull request before Review 1            | Starts                                                                                                       |
| ------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `wallet-api-ci.yml` (light)                                               | nothing                                      | the Hub or a person (dispatch), push to `develop`/`staging`/`main` (the release pull requests' light checks) |
| `cancel-light-wallet-api-ci.yml`                                          | no runner (job skipped)                      | push to every other branch, closed pull request                                                              |
| `release-source-branch.yml`, `release-pr-author.yml`                      | nothing (release pull requests only)         | pull request into `staging`/`main`                                                                           |
| `release-pr-status.yml`                                                   | job skipped for a signal that did not run    | signal completion, every 10 minutes, by hand                                                                 |
| `release-gate-main.yml`                                                   | job skipped but for the release pull request | release pull request into `main` (a person re-runs it)                                                       |
| `auto-release-pr.yaml`, `ensure-branches.yml`                             | nothing                                      | push to `develop`/`staging`, `main`                                                                          |
| `wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml` (deploy) | nothing                                      | push to their branch, by hand                                                                                |
| `breez-lnurl-image.yml` (deploy)                                          | nothing                                      | push to `develop` that changes `docker/breez-lnurl/` or the workflow, by hand                                |

Control workflows build and test nothing: `release-pr-author.yml`, `release-source-branch.yml` (one concurrency
group per pull request, a newer event cancels the older signal), `ensure-branches.yml` (a newer push to `main` cancels
the older run), and `release-pr-status.yml`, `release-gate-main.yml` and `auto-release-pr.yaml`, which are serialized
by design (`cancel-in-progress: false`: the status sweep works through every open pull request, the release automation must not stop half-way; a completion with nothing to do gets a
group of its own, so it never replaces a waiting run). A concurrency group without `queue: max` holds one run in progress and at most one
waiting run: with `cancel-in-progress: false` a run in progress is never cancelled, and a newer run replaces a waiting
one of the same group, which ends cancelled; the newest run decides. Deploy workflows (`wallet-api-dev.yml`,
`wallet-api-stg.yml`, `wallet-api-prd.yml`) have no workflow concurrency, so each pushed head is built; their promote
job is serialized per tag with `cancel-in-progress: false`, so a promote in progress is never cancelled, a newer
promote replaces a waiting one of the same tag, and the newest head is published. The deploy workflow
`breez-lnurl-image.yml` is serialized as a whole per ref with `cancel-in-progress: false`; only `develop` publishes, so no
two runs of it push at the same time, and a start on another branch replaces no waiting `develop` run.

### The test of the rule

`test/workflow-ci-start-rule.spec.ts` (part of `npm test`, so of the light check Test) reads every workflow and fails
when:

- a workflow can take a runner on a pull request event (`pull_request`, `pull_request_target`, `pull_request_review`,
  `pull_request_review_comment`, `issue_comment`, `workflow_run`) before Review 1: such an event is allowed only in
  the workflows listed for it, `pull_request` only with the branches `staging` and `main`, and every job of such a
  workflow carries exactly its pinned condition (the light job condition, release pull requests only, the status job
  condition or the condition of the release gate of `main`) or is skipped (`if: false`);
- a light workflow has a trigger other than `pull_request` (types exactly `opened`, `synchronize`, `reopened`), `push`
  to exactly `develop`, `staging` and `main`, and `workflow_dispatch` with the required string inputs `pr` and `head`,
  or its concurrency group is not exactly the pinned group (`LIGHT_GROUP` of `test/workflow-ci-rule.fixtures.ts`: the
  branch, a release pull request by its number) with `cancel-in-progress: true`;
- the canceller does not run exactly on its pushes (outside `develop`, `staging` and `main`) and on closed pull requests, has another group than its workflow for the branch (the test evaluates both groups for
  several branch names, for a closed pull request of a branch, of a release, of a fork and into another base), lacks
  `cancel-in-progress: true`, has a permission, or a job that is not skipped; or a light workflow has no
  canceller;
- a retired workflow of the old in-repository gate and guard (`ci-after-review-1.yml`, `a38-guard.yml`,
  `a38-pr-event.yml`) is back, or a `workflow_run` follows `dfx pr guard`, `a38 pr event` or `ci after review 1`;
- a stable control workflow (the canceller, `release-source-branch.yml`, `release-pr-author.yml`,
  `release-pr-status.yml`, `release-gate-main.yml`) differs from its pinned normalised content hash (SHA-256 of the
  parsed file with sorted keys; comments do not count);
- a light job does not start with the step "Check the dispatched head" exactly as pinned (before any checkout, keys
  exactly `name`, `env` and `run`), a light job has `continue-on-error` in any form, a key outside its pinned set
  (`needs`, `container`, `services`, `strategy`, ...), another `runs-on`, `env` or actions than pinned, or a light job
  or the light workflow sets `defaults`, or the light workflow sets `env`;
- a pinned job condition's raw value is not a single expression (no `${{` at all, or one `${{ }}` around the whole
  value without `${{` or `}}` inside);
- a light job of a dispatched run does not post its commit status exactly as pinned (`pending` in the second step, the
  result in the last one, under its own name), names the token in another step, has a checkout whose inputs are not
  exactly `persist-credentials: false`, or the workflow's permissions are not exactly `contents: read` and
  `statuses: write`;
- a job other than `Result lists` judges the two lists, or its step does not take the whole lists on `develop`, the
  touched rows on the branch of a pull request, and nothing on `staging` and `main`;
- `Result lists` fails for a row of a heavy run on a pull request, or does not post `heavy test rows` exactly as pinned;
- a step of a light job has `continue-on-error` in any form;
- a later step of a light job has an `if:` with a status function that is not exactly `success()` or a top-level
  conjunction starting with `success() &&` (`cancelled()` is refused), and is no exactly pinned cleanup step;
- a job outside the light workflow carries a required check name (Format, Lint, Build, Test, in any case), or a job of
  any workflow carries a required release status name (`Release source branch`, `Release PR from the bot`);
- the trigger set of a workflow differs from its pin: every workflow's triggers are pinned completely (names, branches,
  types, inputs, schedules, the workflows a `workflow_run` follows), so any other trigger (`status`, `check_suite`,
  `check_run`, `merge_group`, `repository_dispatch`, `pull_request_target`, ...), push branch or followed workflow
  fails, and so does a workflow without a pin;
- this section no longer states the rule for a draft (the Review 1 record alone, without the label `ci`) word for word, or
  no longer documents the remedy for old branches;
- a heavy check is in the CI: a job of any workflow, whatever starts it (also only by hand), is no listed light, control,
  canceller or deploy job;
- any job has a service or a container, starts a browser or a service, runs a heavy suite or
  `scripts/heavy-runs/run.js`, starts a workflow (the Hub of agent.dfx.swiss dispatches the light checks, no job here),
  uses Docker outside the deploy jobs, or a control job runs a build or test tool. A script of `package.json` counts by
  what it runs, also through another script, and however it is called (`run`, `run-script`, quotes, another package
  manager, `node --run`); a name only a variable or a command gives counts as heavy (`test/heavy-commands.fixtures.ts`);
- a deploy or serialized control workflow loses its non-cancelling concurrency, a workflow other than a control
  workflow uses `schedule` or `workflow_run`, or a condition reacts to a label other than `ci`;
- a job of any workflow is not classified in `.github/a38.json`, or a workflow is neither required nor ignored in
  `.github/pr-guard.json`.

It also evaluates the pinned conditions with a small reader of GitHub expressions (`test/workflow-ci-rule.fixtures.ts`)
for pushes, release and ordinary pull requests, forks, stale dispatches and workflow completions, and runs the head
check with bash, including a mutation of each of its checks.

## Development and release workflow

The workflow is defined in the A38 method, chapters
[Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow),
[Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges) and
[Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches). The sections below
hold the facts of this repository. Beside the method:

- Development, deployment, and switching a feature on are separate steps.
- An AI agent, on its own and within its existing permissions, develops and tests locally. Once its feature pull
  request is merged into Develop, it tests the feature there. Once the release pull request from Develop into Staging
  that the release automation opened is merged, it runs regression tests of the existing functions there and, for a
  feature that has a switch and is off there, tests that it is really off and has no unintended effect. Who merges the
  two pull requests, and whether a feature has a switch, is defined in the chapters above. Then it
  reports to a person that the change is ready for
  Production. A failed test stops it: it goes on to no further stage and reports no successful release.
- To switch a
  feature on, the agent changes the switch line in `stg.ts` and `prd.ts` (and in `loc.ts` when the order names it).
  Who merges that change into Develop and from Develop into Staging is defined in the chapter
  [Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges). Once it is
  merged into Develop (no new functional
  test there) and from Develop into Staging, the agent tests the feature and runs regression tests there, and reports to a
  person that it is ready for Production; after a failure it recommends no release.
- Production is rolled out only after two valid approvals
  from whitelisted keys (section "Production rollout").

### Which reviews a pull request needs

A pull request into `develop` gets Review 1 and then Review 2. Which of them Ready and a merge need, and who decides that,
is defined in the A38 method, chapter
[Which reviews Ready and a merge need](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#which-reviews-ready-and-a-merge-need).
The value of the organization's merge setting for this repository and base is on the page
`/o/<org>/settings/merge-rules` of agent.dfx.swiss and in `agent-platform repo merge-rule list --org <org>`.

The list `one_review_authors` of `.github/pr-guard.json` waives no review on the platform: the Hub's decision on Ready
and the merge does not ask it. For this repository only the local `agent` CLI acts on it: there a task whose pull request
was opened by a listed login can be finished and marked ready without the second review. No A38 guard
workflow runs here, and the approval gate drops the effect of the list where reviews are records, as they are here.

### Merging

Which reviews a merge needs is in the section above. Who merges and under which conditions is defined in the A38 method, chapter
[Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges). Facts of
this repository:

- The required checks are the light checks Format, Lint, Build and Test of `wallet-api-ci.yml`; a skipped or missing
  one is not green. `Result lists` and `heavy test rows` hold the merge through the Hub.
- the branch rule of the base is satisfied, a required approval included: while a rule requires one, the agent merges
  only after a person has given it.

The same chapter defines who merges the release pull request from `develop` into `staging`. That pull request
carries only changes that already passed the conditions above on `develop`. The Hub leaves it out for A38 (`.github/pr-guard.json`
excludes `staging`), so no review records are given for it. Its
conditions on its final head are:

- it was opened by the release automation, and its head is `develop` of this repository;
- every required check is green on that head, from a real run (a skipped light check is not green);
- GitHub reports no conflict with the base;
- the branch rule of `staging` is satisfied, a required approval included: while a rule requires one, the agent merges
  only after a person has given it.

Its light checks start by themselves, draft or not: it is the exception of point 5 (section "CI start
rule"; a run held for approval needs the approval of a maintainer with write access first). Once these light checks are green on the head and the
conditions above are met, the pull request is marked ready for review and merged. Marking a release pull
request ready for review starts no light check; it starts only the signal jobs of
`release-pr-author.yml` and `release-source-branch.yml` (their `ready_for_review` trigger, each job a few seconds, its
exact first step "Check the release pull request" and an echo), whose completion starts `release-pr-status.yml` to read
the new state at once. The trigger stays: without it the statuses would wait for their sweep.

### Branch flow and deployments

The branch flow is defined in the A38 method, chapter [Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow). The release path is `develop` -> `staging` -> `main`: a push to `develop` deploys DEV and a push to `staging` deploys STG; a push to `main` only publishes the image tag `latest`, and PRD is rolled out only after two valid approvals from whitelisted keys (section "Production rollout"). `.github/workflows/auto-release-pr.yaml` runs after every push to `develop` or `staging` (and by hand) and opens the release pull requests `develop` -> `staging` and `staging` -> `main` whenever the head has commits the base lacks and no such pull request is open. The check `Release source branch` fails a pull request into `staging` whose head is not this repository's `develop` and one into `main` whose head is not this repository's `staging`.

`Release source branch` also fails a pull request into `main` whose `staging` head carries a non-merge commit that is on
neither `main` nor `develop` (a commit made on `staging`, or a squash or rebase merge of the release).

The rule of this repository, as of every DFX repository:

- `develop` deploys the Develop environment (DEV) only. `staging` deploys the Staging environment (STG) only, with the
  feature configuration of Production (`stg.ts`, equal to `prd.ts`). `main` is the branch of Production. No
  environment deploys from another branch, and `staging` never follows `main`.
- Deployments to Develop and Staging are automatic today: a merge into `develop` or `staging` rolls out its environment
  with no manual step and no approval between the merge and the rollout. Planned and approved: a two-key gate for all
  environments, Develop and Staging included. Production is rolled out only after two
  valid approvals from whitelisted keys; a merge into `main` is not the production rollout (section
  "Production rollout").
- Host names of the environments have the form `<env>-<service>.<zone>` (for example `stg-app.dfx.swiss`), never
  `<env>.<service>.<zone>`.

Which branch publishes the image of which environment (`.github/workflows/`):

| Environment | Branch    | Workflow                                                                                                                               | Image tag | Environment file |
| ----------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------- |
| Develop     | `develop` | `wallet-api-dev.yml`, on every push to `develop`                                                                                       | `beta`    | `dev.ts`         |
| Staging     | `staging` | `wallet-api-stg.yml`, on every push to `staging`                                                                                       | `stg`     | `stg.ts`         |
| Production  | `main`    | `wallet-api-prd.yml`, on every push to `main`; publishes `latest` only; rollout after two key approvals (section "Production rollout") | `latest`  | `prd.ts`         |

The workflows publish the image tags; which server runs a tag, and with which `ENVIRONMENT`, is set outside this
repository, so the last column names the file meant for that environment. `test/release-workflows.spec.ts` (part of
`npm test`) pins the column "Branch" of this table: it fails when a release workflow runs on a push to another branch
or loses its check of the publishing branch. It also pins the pairs of `auto-release-pr.yaml` and the branches the
release gates judge. The image tag is not tested.

Where this repository still differs from the rule:

- Which server runs a tag is set outside this repository, so this repository does not show that a published `beta`
  or `stg` reaches its host without a manual step.
- Until an admin has made the switch-over steps of the section on the two gates above (default branch `develop`, the
  new required statuses of `main` and `staging`), the release flow does not work: no release pull request is merged
  before them.

Further settings outside the files of this repository: merge commits allowed for the release pull requests; no required reviewers and no wait timer on the environments; and
the rollout of the tags `beta` and `stg` to their hosts without a manual step today (planned: the two-key gate for all
environments of the section "Production rollout"; the tag `latest` is rolled out only after the two approvals from whitelisted keys).

### Production rollout

Production is rolled out only after two valid approvals from whitelisted keys. A merge into `main` by a person
is not the production rollout.

Today Develop and Staging deploy automatically from `develop` and `staging`, without an approval. Planned: Develop and
Staging also need two key approvals; an approved two-key gate for all environments is designed and built in a task of its own.

- `wallet-api-prd.yml` stays enabled and only publishes the image tag `latest` (and the commit SHA tag) on a push to
  `main`; so does the release by hand of [docs/release-image.md](docs/release-image.md), the fallback when the
  workflow cannot run. Publishing `latest` is no production rollout, and neither the
  published tag nor the notice `image-published` to the infrastructure may roll Production out.
- A pull agent on the production host that follows `latest` would roll out without the two approvals, so such an agent
  must not be armed there.
- Open point: no tool for the two approvals exists yet. Without both approvals, Production of this
  service is not rolled out. Until the tool exists, it is rolled out only by hand, after the two approvals.

### Feature configuration

The feature configuration of this repository is in `src/config/environments/`: `dev.ts`, `stg.ts`, `prd.ts`, and
`loc.ts` (local development and the test suite), one per value of `ENVIRONMENT`, of the type `EnvironmentConfig`
(`environment-config.ts`) and listed in `index.ts`. Its switches are in four sections: `walletFamilies` (`bitcoin`,
`spark`, `evm`, each `true` or `false`), `walletNetworks` (one switch per network, the list `WALLET_NETWORKS` of
`src/config/wallet-networks.ts`, each `true` or `false`; README.md, "Wallet networks"), `walletFeatures` (one switch
per feature that is deployed before it is released, the list `WALLET_FEATURES` of `src/config/wallet-features.ts`, each
`true` or `false`; README.md, "Features"), and `walletLookups` (`lnurl`, `true` or `false`; `ens`, only `false` until step 7b of
[docs/sync-migration-plan.md](docs/sync-migration-plan.md)). Feature switches live only in these files; no environment
variable sets one (README.md, "Wallet families"; the Bitcoin sync is the exception named in point 5 below). Secrets
and connection settings stay in environment variables. A new switch is a key of `EnvironmentConfig` or of one of its
sections, and all four files set it. The fifth section, `walletLifetimes`, holds no switch but two settings in whole
seconds, the lifetimes of short-lived challenges (`src/config/wallet-lifetimes.ts`; README.md, "Configuration"); Staging
and Production set them alike too, and only on `loc` an environment variable may set one, so a test sees one expire.

Equal feature configuration does not make Staging equal to Production in every respect: networks and connections
differ outside these files, for example the Electrum servers. The Bitcoin networks themselves are the same on every
hosted environment: wallet-api answers and the sync service may sync `Bitcoin` and `BitcoinMutinynet` on `dev`, `stg`,
and `prd` alike, and `BitcoinTestnet4` and `BitcoinRegtest` only on `loc` (`bitcoinBlockchainsOf` in
`src/bitcoin/chain/chain-networks.ts`, README.md "Bitcoin networks"; which of them the sync service syncs is set by
`SYNC_BITCOIN_BLOCKCHAINS`). A test on Staging covers the feature configuration of Production, not its servers.

How this repository implements the chapter
[Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches) of the A38 method,
and where it stands:

1. One versioned file per environment (`dev`, `stg`, `prd`, and `loc` for local runs and tests) holds only non-secret
   boolean switches and the two lifetimes above; secrets and connection settings stay in environment variables. Met.
2. The key set is a type over one list of features, so a missing or extra key fails the build; a test checks that every
   file has exactly the keys, with only booleans for the switches and only numbers for the lifetimes, and that an
   unknown environment name is refused. Met:
   `Record<WalletFamily, boolean>` over `WALLET_FAMILIES`, `Record<WalletNetwork, boolean>` over `WALLET_NETWORKS`,
   `Record<WalletFeature, boolean>` over `WALLET_FEATURES`, `WalletLookupSwitches` over `WALLET_LOOKUPS` (`lnurl` a
   boolean, `ens` only `false`, `src/config/wallet-lookups.ts`), and `WalletLifetimeSeconds` over `WALLET_LIFETIMES`;
   `test/environment-configs.spec.ts`, `test/wallet-families.spec.ts`, `test/wallet-networks.spec.ts`,
   `test/wallet-features.spec.ts`, `test/wallet-lookups.spec.ts`, and `test/wallet-lifetimes.spec.ts`.
3. The environment is selected once at boot by `ENVIRONMENT`; a missing or unknown value stops boot and never falls
   back to a default. Met (`src/config/environment.ts`). A local run (`ENVIRONMENT=loc`) may select the file of `dev`
   or `stg` instead with `WALLET_LOC_PROFILE` (README.md, "Configuration"), for a local or isolated stack that needs
   the relying parties and switches of that environment with the networks of `loc`; it selects a whole file, never one
   switch, and on `dev`, `stg`, and `prd` any value stops boot, so no hosted environment ever runs with it.
4. Code reads a switch only through one accessor, never the file directly. Partly met: the files are read only by one
   module per section, `src/config/wallet-families.ts` (`readWalletFamilies`, `WalletFamilies`),
   `src/config/wallet-networks.ts` (`readWalletNetworks`, `WalletNetworks`), `src/config/wallet-features.ts`
   (`readWalletFeatures`, `WalletFeatures`), `src/config/wallet-lookups.ts` (`readWalletLookups`, `WalletLookups`), and
   `src/config/wallet-lifetimes.ts` (`readWalletLifetimes`, `WalletLifetimes`), and `test/environment-configs.spec.ts`
   fails when any other module of `src/` imports an environment file, by a relative path or by a `src/` path. Deviation:
   five accessor modules instead of one. Recommendation: one accessor over the whole `EnvironmentConfig` that the five
   modules use, in a pull request of its own.
5. Off everywhere means here: the routes of a switched-off feature refuse before validation, database access, and
   outbound
   requests (`PUT /v1/wallet/addresses` after its session check, README.md "Wallet families"), its sync jobs do not
   run, and nothing calls its client. Met for `spark` (the Spark sync runs only while it is
   on, `src/sync/spark/spark-config.ts`), for `evm` (its sync module reads no variable and makes no
   job while it is off, `test/evm/evm-off.spec.ts`), and for `fiatBalances`
   (`GET /v1/wallet/fiat` answers 403 `WalletFeatureDisabled` before the session check; the fiat balance job
   (`dfx.fiat-balances`) exists only while it and `dfxHistory` are on, `src/sync/dfx/dfx-fiat-config.ts`, and logs
   nothing while it is off, and the matching of the merged history reads the movements only then;
   `test/fiat/fiat-http.spec.ts`, `test/sync/dfx/dfx-fiat-module.spec.ts`, `test/sync/dfx/dfx-module.spec.ts`,
   `test/sync/dfx/fiat-history.db-spec.ts`; the fiat holdings of the portfolio and the job `dfx.fiat-rates` exist only
   while it, `dfxHistory`, and `portfolioHistory` are on, `test/portfolio/portfolio-sync.db-spec.ts`,
   `test/portfolio/portfolio-http.db-spec.ts`); the family switch
   is tested in both positions for routes of all three families (`test/wallet-families.spec.ts`,
   `test/bitcoin-family-guard.spec.ts`, `test/addresses-family-guard.spec.ts`, `test/spark/spark-http.spec.ts`).
   Deviation: the Bitcoin sync jobs start from `SYNC_BITCOIN_BLOCKCHAINS` (`src/sync/bitcoin/bitcoin-config.ts`) and
   do not read the `bitcoin` switch, so they would keep running with `bitcoin` off; so would the timer of wallet-api
   that removes expired prepared Bitcoin payments from its database (`src/bitcoin/bitcoin-send.store.ts`).
   Recommendation: a follow-up that starts both only while `bitcoin` is on, with tests of both positions. The lookup
   `lnurl` is tested in both positions (`test/wallet-lookups.spec.ts`, `test/lnurl/lnurl-lookup-http.spec.ts`,
   `test/sync/lnurl/lnurl-module.spec.ts`), alone and together with the feature `openCryptoPay`, which shares its routes
   and its sync job; `ens` has only the off position until its sync exists, so only that
   position is tested. Met for the wallet features:
   while a feature is off, its routes answer 403 `WalletFeatureDisabled` before the session check, validation, and
   database access (`WalletFeatureGuard`, which
   fails closed for a guarded route without a feature), a sync job of a feature is registered only while its switch is
   on, and `test/wallet-features.spec.ts` and the tests of each feature cover both positions
   (`test/dfx-history/dfx-history-http.spec.ts`, `test/sync/dfx/dfx-config.spec.ts`, `test/sync/dfx/dfx-module.spec.ts`
   for `dfxHistory`, `test/ultra-feature-guard.spec.ts` for `ultra`, `test/business-receipts/business-receipt-http.spec.ts`
   for `businessReceipts`, `test/send/bitcoin-cancel.controller.spec.ts` and `test/send/bitcoin-cancel.spec.ts` for
   `bitcoinCancel`, `test/destination/destination-http.spec.ts` for `destinationCheck`, which has no sync job,
   `test/send/bitcoin-speed-up.controller.spec.ts` and `test/send/bitcoin-speed-up.spec.ts` for
   `bitcoinSpeedUp`, `test/price-value.spec.ts` and `test/send/bitcoin-send-fiat.spec.ts` for `fiatValues`,
   `test/dfx-history/history-ids.spec.ts`, `test/dfx-history/dfx-history.spec.ts`,
   `test/bitcoin-account-answer.spec.ts`, `test/send/bitcoin-send.controller.spec.ts`,
   `test/send/ultra.controller.spec.ts` and `test/business-receipts/business-receipt-http.spec.ts` for
   `opaqueHistoryIds`, `test/send/transaction-confirmation.spec.ts` for `transactionPasskeyConfirmation`,
   `test/email-login/email-login.controller.spec.ts` for `emailPasswordLogin` with `passwordWallet`, which its routes
   need as well, `test/spark/spark-lightning-address-http.spec.ts` for `lightningAddress`,
   `test/deuro-frankencoin/config-feature.spec.ts`, `test/deuro-frankencoin/deuro-frankencoin-http.spec.ts` and
   `test/evm/evm-start-check.spec.ts` for `dEUROFrankencoin` with the family `evm`, without which it has no
   effect, `test/swap/`, `test/send/bitcoin-swap.service.spec.ts`, `test/spark/spark-service.spec.ts`,
   `test/sync/dfx/swap-assets.spec.ts`, `test/dfx-history/swap-history-view.spec.ts` and
   `test/sync/dfx/swap-history.db-spec.ts` for `dfxSwap`, `test/open-crypto-pay/open-crypto-pay-http.spec.ts`,
   `test/sync/open-crypto-pay/open-crypto-pay-module.spec.ts`, `test/lnurl/lnurl-lookup-http.spec.ts`,
   `test/sync/lnurl/lnurl-module.spec.ts`, `test/destination/destination.spec.ts` and
   `test/spark/spark-send-lookup.spec.ts` for `openCryptoPay`). Deviation:
   `openCryptoPay` shares the LNURL lookup routes and `POST /v1/wallet/destination` with targets that are no OpenCryptoPay
   link, so while it is off and the lookup `lnurl` is on, a link is refused only after the session check and the check of
   the text that names it (403 `WalletFeatureDisabled`; README.md, "Lookups"), and a send made while it was on goes on.
   Recommendation: keep it so; only the target says which switch it needs, and switching the feature off must strand no
   payment. Deviation: an e-mail account
   (`emailPasswordLogin`) created while the feature was on
   keeps, while `emailPasswordLogin` is off, its sessions, its seed routes (`GET/POST /v1/wallet/seed`), every other
   account route and its payment confirmation (`EmailConfirmations`, which reads neither `emailPasswordLogin` nor
   `passwordWallet`); only its sign-in (`login`) and its password change are refused. While `passwordWallet` is off,
   its seed routes answer 403 `WalletFeatureDisabled` like those of every password wallet, so it cannot load its seed
   and reaches its coins only with its recovery words. Recommendation: keep it so; switching `emailPasswordLogin` off
   must not strand the coins of such an account. Exempting e-mail accounts from `passwordWallet` would be an owner
   decision.
   `transactionPasskeyConfirmation` is also the field `confirmation` of `POST submit` of the Bitcoin and Ultra routes,
   which stay on: while it is off, submit ignores the field whatever it holds, and while it is on it refuses a signed
   submit without a valid one after the family check, the session check, the JSON type check, the submit budget and
   the service's checks of the signed transaction and of an already queued payment (README.md, "Transaction
   confirmation"). It is also the confirmation of a Spark send: while it is on,
   `POST /v1/wallet/spark/send/:id/confirm/begin` answers the challenge of a prepared send, `POST
/v1/wallet/spark/send/:id/confirm` refuses a send without a valid `confirmation` (403
   `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid`), and `POST /v1/wallet/spark/send/:id/signature`
   refuses the signature of a package whose amount and fee were not confirmed that way (403
   `TransactionConfirmationRequired`), each after the family check, the session check and the validation of the body
   (`test/spark/spark-confirmation.spec.ts`, `test/spark/spark-http.spec.ts`); while it is off the begin answers 403
   `WalletFeatureDisabled` and the other two ignore it.
   `fiatValues` is also the response field `fiat` of `POST prepare`, a route that stays on: while it is off, prepare
   reads no price and answers without it (README.md, "Features"). Deviation: the broadcaster of the sync service follows a cancelling replacement (status
   `replaced`, no new broadcast of the payment while its replacement is out) whatever `bitcoinCancel` says; while it is
   off no replacement can be made, and `POST submit` queues no replacement (403 `WalletFeatureDisabled`), so this
   concerns only replacements queued while it was on. Recommendation: keep it so; switching the feature off must not
   let the sync service send a cancelled payment again. The same holds for a speed-up (`bitcoinSpeedUp`): the sync
   service follows every version of a payment (older versions `replaced` once a newer one is in a block, newer ones
   `rejected` at once once an older one is, also a cancellation) whatever the switch says, and while it is off
   `POST submit` queues no speed-up and no child (403 `WalletFeatureDisabled`).
   Recommendation: keep it so, for the same reason. Deviation: three changes of `bitcoinSpeedUp` hold whatever the
   switch says, so prepare, submit and cancel do not answer exactly as before it while it is off: `POST prepare` does
   not offer an unconfirmed output of an out-of-date version of a payment and `POST submit` refuses a payment that
   spends one (410 `PrepareExpired`); a cancellation prepared again ends the one prepared before and not submitted,
   which no longer counts toward the cap of live prepares; and a payment with a speed-up queued while the feature was
   on answers 409 `PaymentSpedUp` with `replacedBy` (cancel of a version that is out of date, submit once its speed-up
   is in a block) (README.md, "Features" and "Speed up a transaction"; docs/payment-lifecycle.md). Recommendation: keep
   it so; the outputs of an out-of-date version are gone whatever the switch says, a payment cancelled while the
   feature was on can still be replaced by its versions, and the client finds the live version without the fields of
   the feature. Deviation: `GET /v1/wallet/history/:id/receipt` (on while `businessReceipts` and
   `dfxHistory` are on) answers a chain entry with the chain receipt, and refuses it while `chainReceipts` is off (403
   `WalletFeatureDisabled`) or the `bitcoin` family is off (403 `WalletFamilyDisabled`) only after the session check,
   the receipt budget, the check of the query, and the read of the entry, because only the entry says whether it is a
   chain entry (README.md, "Business receipts"). Recommendation: keep it so; the route itself is refused before the
   session check while its own switches are off. Deviation: a feature that
   is a request field of a route that stays on (`hardwareWallets`, `bip32Derivation` of `POST prepare`) refuses that
   field with the same answer only after what the route does before its service runs: the family check
   (`BitcoinFamilyGuard`), the session check (which reads the session from the database), the JSON type check, and the
   prepare budget (429 `PrepareRateLimited`); it comes before every check of the service and before any database
   access of the route's own logic (README.md, "Features"), because the route itself must keep working without the
   field. The same holds for the field `swap` of `POST prepare` and `POST /v1/wallet/spark/send` (`dfxSwap`): while it
   is off, a request with it is refused after what the route does before its service runs and before every check of the
   service, and nothing is stored (README.md, "Swap"). A payment of a swap stored while `dfxSwap` was on is sent and
   followed to its end while it is off, and shows as an ordinary payment as soon as it is off. Recommendation: keep it so; a request
   field cannot be refused before the route that carries it, and switching the feature off must not stop a payment
   already made. Deviation: `customFeeRate` refuses no route and no
   field: it changes the answers of two routes that stay on, `custom` of `GET fees` and the check of
   `feeRateSatPerVb` in `POST prepare` (422 `FeeRateOutOfRange`, `feeRateLimits`), and while it is off both answer
   exactly as before the feature (README.md, "Features"; `test/custom-fee-rate.spec.ts` tests both positions).
   Recommendation: keep it so; refusing `feeRateSatPerVb` while the feature is off would break the clients that send
   it today. Deviation: `nextBlockFee` refuses no route either: it adds `nextBlock` to `GET fees` and widens the bound
   of `customFeeRate`, and while it is off both routes answer exactly as before (`test/next-block-fee.spec.ts` tests
   both positions); the fee job of the sync service stores the mempool fee histogram whatever it says.
   Recommendation: keep it so; the histogram is one more read of the same job. Deviation: `opaqueHistoryIds` refuses no route and no field: it changes the ids of
   `GET /v1/wallet/history`, `GET /v1/wallet/history/:id` and its receipt and adds `historyId` to the answers of the
   Bitcoin and Ultra `account` and `submit` routes, which stay on; while it is off, all answer exactly as before the
   feature and `wallet_history_id` is neither read nor written (README.md, "History ids";
   `test/dfx-history/history-ids.spec.ts`, `test/dfx-history/dfx-history.spec.ts`,
   `test/bitcoin-account-answer.spec.ts`, `test/send/bitcoin-send.controller.spec.ts`,
   `test/send/ultra.controller.spec.ts` and `test/business-receipts/business-receipt-http.spec.ts` test both
   positions). Recommendation: keep it so; the routes must keep working without the feature. Deviation:
   `passwordWallet` is also a request value of
   the imported-seed writes, which stay on, and of the key slots of the wallet routes (`walletManagement`): while it is
   off, a `passphrase` slot answers 400 `SlotKindNotSupported`
   (not 403) after the session check, the JSON type check, and the write budget of the route (429
   `ImportedSeedRateLimited` on the imported-seed writes, 429 `WalletsRateLimited` on the wallet routes, where the
   plaintext check comes before the JSON type check), so it counts against the budget. On `POST imported-seeds/:id/slots` the JSON type check no longer asks such a slot for a
   `credentialId`, where before the feature one without it answered 400 `BadRequest` before the budget; on
   `POST imported-seeds` the answer is unchanged (README.md, "Features"). Recommendation: keep it so; the slot kind is
   checked by the service that checks every other field of a slot. Deviation: `ultra` has no sync job of its own; the
   Bitcoin sync derives, scans and watches every stored `wsh(` descriptor whatever `ultra` says, the portfolio job
   counts their addresses, the matching job of the DFX history (while `dfxHistory` is on) takes their transactions, and `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/cancel` releases an Ultra
   prepared payment while `ultra` is off. While it is off no descriptor can be registered, so this concerns only
   descriptors stored while it was on. Recommendation: in the follow-up of the Bitcoin sync above, the sync leaves out
   `wsh(` descriptors and the cancel route leaves out Ultra prepared payments while `ultra` is off, with tests of both
   positions. Deviation: `walletManagement` switches off its
   routes (`/v1/wallet/wallets`), so while it is off no wallet is created or deleted and no key slot changes through
   them, but the wallets an account created while it was on stay in force: `POST account`, `POST balance-history`, and
   the receipts still answer for their ids (for an `xpub` wallet they still top up its derived addresses to the gap
   limit), `prepare` still spends the coins of a private-key wallet as that wallet, the sync service keeps their
   addresses watched, and a password change or a passkey revocation still changes their slots (README.md, "Wallets").
   No route serves the wallet list while it is off, so a device without its own copy cannot read a private-key
   wallet's ciphertext and slots then, and a password change that must name such a wallet's passphrase slot answers 409
   `PassphraseSlotsMismatch` until the feature is on again. Recommendation: keep it so; switching a feature off must not
   hide or strand coins that a user holds in such a wallet on the server; switch `walletManagement` off only together
   with `passwordWallet`, or after its private-key wallets are gone.
6. Runtime overrides may only switch further off, never on. Met for the switches of the files: there is no runtime
   override; they are read once at boot and do not change while the process runs. The Bitcoin sync of point 5 is the
   exception: a deployment variable starts it whatever the `bitcoin` switch says.
7. Each file sets its switches as that chapter says for a new feature and for `stg` and `prd`; a test checks that `stg`
   equals `prd` (section "Staging equals Production"). Deviation: the families `spark` and `evm` may stay off in `dev`
   against this point, an approved exception, and for Spark by the architecture rule
   ([docs/architecture-rule.md](docs/architecture-rule.md), the section "Where the logic lives" above, and REVIEW.md),
   which comes first. The lookup `lnurl` has its sync and is a switch that needs `spark`; `ens` can be on only once its
   sync exists (`src/config/wallet-lookups.ts`). The feature `lightningAddress` needs `spark`
   and may stay off in `dev` while `spark` is off there, as part of this Spark exception, approved for step L1 of the
   Lightning address (pull request #174 switched nothing on). The
   feature `destinationCheck` (the destination check of scan to pay) may stay off in `dev` against this point as well,
   a recorded and approved exception: it leads to Spark payments, and Spark runs on mainnet on
   every deployed server (docs/sync-service.md), so while it is off Develop offers no such payment. Where they are on
   is stated only in `src/config/environments/<env>.ts`. Recommendation: record them as explicit exceptions for
   Develop, or end an exception by an isolated configuration pull request on a person's order once the architecture
   rule allows it. `loc.ts` is the configuration of local runs; its switches are set per switch
   on a person's order (for example one the app's full-stack E2E needs against this service). No test depends on the
   values of any file: a test that needs a switch in a position sets it itself (`test/wallet-features.fixtures.ts`,
   `test/environment-switches.fixtures.ts`; section "Switch changes"). Which feature is on in which environment is
   stated only in the files.

A missing configuration does not pass:

- an environment without its file, or a file without a key of `EnvironmentConfig` or of one of its sections, does not
  compile (`npm run build`, `npm test`);
- a missing, unknown, or non-boolean switch of `walletFamilies` or `walletFeatures`, and a missing or unknown switch of
  `walletLookups`, a `walletLookups.lnurl` that is not a boolean, or a `walletLookups.ens` that is not `false`, stops
  boot;
- `test/environment-configs.spec.ts` (part of `npm test`) fails for an optional key of `EnvironmentConfig` or of one of
  its sections, for a section that a file does not set, for a value that is not a boolean, for a key or type that
  differs from `prd.ts`, and for a value of `stg.ts` that differs from `prd.ts`.

### Staging equals Production

That `stg.ts` and `prd.ts` set every switch alike is defined in the A38 method, chapter
[Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches). Here:

- It holds for every section, `walletFamilies`, `walletLookups` and `walletFeatures`, and for every section or switch
  added later. There is
  no exception: no allowlist, no skip of the test, no second file, no override that switches a feature on, and no
  environment variable that switches a feature on Staging outside these files. The Bitcoin sync that
  `SYNC_BITCOIN_BLOCKCHAINS` starts whatever the `bitcoin` switch says is an existing deviation named in points 5 and 6
  of "Feature configuration", not an exception to this rule. The emergency switch-off stays as section "Emergency
  switch-off" says; its follow-up configuration pull request changes `stg.ts` and `prd.ts` together.
- Interpretation (the owner may correct it): the rule applies to the versioned
  files at every commit of every branch. An activation or deactivation pull request therefore changes the line of the
  switch in `stg.ts` and `prd.ts` together (section "Switch changes"), and the only difference left is one in time:
  for the versioned files between the deployment of `staging` and a person's merge into `main`, for the running
  Production until its rollout (section "Production rollout"), and for an emergency switch-off until its follow-up
  configuration pull request (section "Emergency switch-off"). That is how a change is tested on Staging before
  Production. How a difference between `stg.ts` and `prd.ts` themselves is repaired is defined in that chapter. Beside
  it: because Production is live, the fix normally sets the Staging value to the Production value, and where the
  Production value is the mistaken one, a person decides as well.
- Properties of an environment that are no feature switches, such as its URLs, networks, database and the test
  networks named above, stay outside these files and may differ.
- `test/environment-configs.spec.ts`, test "sets every switch of stg to the value it has in prd" (part of `npm test`,
  so of the light check Test of `.github/workflows/wallet-api-ci.yml`), compares the whole exported objects
  `StgEnvironment` and `PrdEnvironment`: the union of the keys at every level and every value. It fails for every
  switch that differs or that only one file has, and names each one with both values, for example
  `walletFeatures.ultra: stg=true, prd=false`. It needs no change when a switch or a section is added.

### External providers: mocks on Develop and Staging

External providers such as banks and mail services are covered by mocks, so that everything can be simulated
completely. This rule is approved. The test-suite part of this rule stands in the public app
repository (DFXswiss/app, CONTRIBUTING.md, "What 100 % means").

- On Staging and Develop, external providers are covered by mocks, so that everything can be simulated completely.
- Whatever can be covered by tests is covered by tests.

Interpretation (the owner may correct it):

- The external providers of this service are the services outside this repository that it talks to, other than the DFX
  API: the Bitcoin indexes and nodes (Electrum), the price source and the price proxy (DFXswiss/pricing-proxy, a company
  service that fronts the real price source, which is why it counts as an external provider here), the Spark SDK and
  its operators, the lookup servers (LNURL, ENS), and every outbound integration added later.
- The DFX API of the same environment (the DFX history, the fiat balances and the swap assets, `SYNC_DFX_API_URL`) is an internal service
  of the environment, not an external provider: on Develop and Staging this service talks to that environment's
  instance, never to a mock of it and never to the production instance. The providers behind it are covered by the API
  under the same rule. The test suites of this repository keep stubbing it.
- In the test suites, too, every external provider is mocked (the test-suite rule named above). A simulator counts as
  a mock. "The provider is switched off in the test environment" is not a mock; a disabled
  provider leaves the function untested.
- On Develop and Staging no feature, process, sync job or route may be off because an external provider is absent, so
  that every flow can be simulated: balances and history, a payment with its broadcast, confirmations and reorgs, fees,
  prices and fiat values, and Spark, Lightning and the lookups where they are on; the DFX history with its fiat balances
  runs against the DFX API of the environment.
- A non-production host (Develop, Staging, a local run or a test) must never reach a real provider with real effect,
  and never a mainnet. Production must never reach a mock or a simulator.
- Whether a public test network or a provider's sandbox counts as a simulator or as a real provider is not decided
  here; the owner decides that. The test networks this service knows are named in section "Feature configuration"
  above.
- A feature switch never differs between `stg.ts` and `prd.ts` for want of a provider (section "Staging equals
  Production"): a provider that is absent on Develop or Staging is covered by its mock or simulator, never by a switch
  that differs; Staging must reach the mock where Production reaches the real provider.
- Prices: while neither `WALLET_PRICE_URL` nor `WALLET_PRICE_HISTORY_URL` is set, the sync service of Develop and
  Staging runs its price jobs on the price simulator (docs/sync-service.md, "Price simulator"); Production never runs it.
  Its current prices are stored as simulated (`price_quote.simulated`). New code that reads a current price to compute or
  to answer a rate for an amount of a mainnet asset refuses a simulated one with 503 `PricesNotSynced`.

Where this repository still differs from this rule (each deviation is fixed in a pull request of its own; the pull
request that added this section changed no behaviour):

- Approved deviation (the mainnet and testnet modes of the wallet the same on Develop, Staging and
  Production): every hosted environment answers and may sync mainnet `Bitcoin` and the public test network
  `BitcoinMutinynet` (`bitcoinBlockchainsOf` in `src/bitcoin/chain/chain-networks.ts`), so Develop and Staging reach a
  mainnet and Production reaches a test network where their Electrum servers are set
  (`SYNC_BITCOIN_BLOCKCHAINS`, `SYNC_<BLOCKCHAIN>_ELECTRUM_URL`). The simulators `BitcoinRegtest` and
  `BitcoinTestnet4` are only for `loc` (local development and the isolated tests).
- Deviation: while `SYNC_BITCOIN_BLOCKCHAINS` is empty the sync service syncs no blockchain, so where the family
  `bitcoin` is on, the Bitcoin routes have no chain data for want of a configured index. Recommendation: every hosted
  environment syncs `Bitcoin` and `BitcoinMutinynet` (docs/sync-service.md, "Mutinynet").
- Approved deviation: Spark runs on mainnet on every deployed server (README.md, "Spark addresses";
  docs/sync-service.md, "Spark"). While `walletFamilies.spark` is on, the sync service of Develop, Staging and
  Production alike runs the Breez SDK on mainnet with `SPARK_BREEZ_API_KEY`, and refuses to start its Spark part
  without that key; a deployed server has no other Spark backend and no switch for one. The Spark simulator is a test
  double for isolated offline automated tests only (docs/sync-service.md, "Spark simulator: a test double only"): it
  lives in `test/support/spark-simulator/`, which the default build never compiles, and is reached only by the tests,
  the hermetic entrypoint `test/support/sync-hermetic-main.ts` and the Docker stage `e2e` (`docker build --target e2e`,
  start command `sync-hermetic`), which no release workflow builds.
- Deviation: the lookup `walletLookups.ens` accepts only `false` until its sync exists (docs/sync-migration-plan.md,
  step 7b), and no LNURL or ENS mock exists yet. Recommendation: their mocks come with their sync.
- Deviation: while `dfxHistory` is on, the DFX link job runs only while `SYNC_DFX_API_URL` and `SYNC_DFX_CREDENTIAL_KEY`
  are both set (with neither, the sync service only warns; with one of them, it does not start), and any `https` origin
  is accepted in every environment (`src/sync/dfx/dfx-config.ts`), so nothing refuses the production origin for that job
  on Develop or Staging. Recommendation: refuse the production origin outside `prd`, as the job of the swap assets does
  (while `dfxSwap` is on, `src/sync/dfx/dfx-swap.module.ts`): it needs only `SYNC_DFX_API_URL`, and without it, or with
  the production origin outside `prd`, the service warns and has no such job.
- Partly met: the Bitcoin tests of `test:sync` run against an Electrum mock (`test/sync/support/electrum-mock.ts`), and
  the tests of the DFX clients stub the DFX API. Whether every outbound client is mocked in every suite has not been
  checked.

### Switch changes

That switching a feature on or off changes only its switch lines is defined in the A38 method,
[Pull request quality rules](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-quality-rules),
rule 6. This applies to every per-environment on/off value of this
repository: `walletFamilies` and `walletFeatures` in `src/config/environments/<env>.ts`, and any comparable
per-environment switch added later, among them `walletLookups.lnurl`. `walletLookups.ens` is no switch yet: it
accepts only `false` until its sync exists (README.md, "Lookups"), so switching it on is a code change of its own.

- Structural rules that hold whatever the values are stay tested: every key
  in every file, boolean values, an unknown environment refused, and `stg.ts` equal to `prd.ts`. A test that needs a
  switch in a position sets it itself (`test/wallet-features.fixtures.ts`, `test/wallet-families.fixtures.ts`,
  `test/environment-switches.fixtures.ts`) or compares with the value the file has.

### Emergency switch-off

Switching a process or a feature off at runtime without a pull request, with an operational switch that can only
switch off, and back to the value of its file, is an explicit emergency exception to this workflow. A configuration
pull request follows it. Switching a feature on beyond its file always needs a pull request. This repository has no
such runtime switch today: the switches change only with a pull request and a deploy.

### Open points

Not settled by this workflow yet: the technical enforcement through GitHub permissions and CI checks, the test
procedure for switching a feature off, and the tool for the two approvals from whitelisted keys of a production rollout (section
"Production rollout").

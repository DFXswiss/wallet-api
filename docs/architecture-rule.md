# Architecture rule: wallet-api answers from its own database only

This rule is binding for this repository, for the DFX Web Wallet in
[DFXswiss/packages](https://github.com/DFXswiss/packages) (`@dfx.swiss/wallet`), and for the wallet in
[DFXswiss/app](https://github.com/DFXswiss/app). It takes precedence over every other document of these repositories.
A text that says otherwise is out of date and is corrected to this rule; until then, this rule applies.

## The rule

The owner's instruction of 2026-12-01, verbatim:

> das wichtigste ist, dass die passkey wallet ausschliesslich aus der wallet-api datenbank abruft, niemals darf ein
> wallet-api endpoint auf einen externen service zugreifen. immer wallet-api auf die interne datenbank, dahinter darf
> es einen sync service interne datenbank zu anderen programmen oder externe anbieter geben. verstehst du ? das muss
> unmissverständlich klar im projekt als regel definiert sein

The rule, as it applies here (German wording binding, English translation below):

1. Die DFX Web Wallet (App und packages/wallet) spricht ausschliesslich mit wallet-api. Es gibt keinen direkten Aufruf
   eines anderen Dienstes aus dem Client: kein Esplora, kein mempool.space, kein CoinGecko, kein RPC. Es gibt genau
   zwei Ausnahmen. Erste Ausnahme (Owner-Entscheide vom 2026-12-01, vom 2026-12-08 und vom 2026-12-30): der DFX-Login
   (`passkey-dfx-account.ts` der App), die bestehenden Kauf- und Verkaufsflüsse der App, das Erteilen eines Auftrags für
   den Swap über DFX aus der Wallet (genau über `PUT /v1/swap/paymentInfos`, ohne `includeTx`) und das Erteilen von
   Bankaufträgen aus der Wallet (Einzahlungsanweisung, Kauf aus dem Guthaben, Verkauf ins Guthaben, Auszahlung, genau
   über `GET /v1/fiat-balance/deposit`, `POST /v1/fiat-balance/buy`, `PUT /v1/fiat-balance/sell` und
   `POST /v1/fiat-balance/payout`) dürfen die DFX API direkt über die bestehende DFX-Anmeldung nutzen; mit diesem Login
   darf die App zudem den lesenden DFX-Verlaufszugang anlegen und an wallet-api übergeben (Owner-Auftrag vom
   2026-12-08); Wallet-Daten (auch Guthaben, Verlauf und der Stand eines Auftrags) gelangen nie über die DFX API in die
   Wallet, sie kommen nur von wallet-api (siehe „Exceptions“). Zweite Ausnahme (Owner-Entscheide D1 und D2 vom
   2026-12-17): die eigenen Anfragen des Geräts beim Scannen und Bezahlen, beide nur für eine gescannte
   Lightning-Zahlung und ohne Login, Wallet-Daten oder Zahlerdaten.
   D1: after the user's confirmation the device fetches the invoice from the DFX API itself, takes the host from its
   own fixed list and the host and link id from the scanned text, and signs only on an exact match. D2: for a Lightning
   address or an LNURL-pay of a host outside the fixed DFX list the device fetches the pay request from the scanned host and the invoice from
   the callback that pay request names, on its origin or on another public https host, and pays exactly that invoice.
   Every other request for it stays with the sync service (see "Exceptions").
2. Jeder Endpunkt von wallet-api liest und schreibt ausschliesslich die interne Datenbank von wallet-api. Kein Endpunkt
   greift während einer Anfrage auf einen externen Dienst oder ein anderes Programm zu: kein HTTP, kein RPC, kein
   Websocket, keine Weiterleitung.
3. Externe Anbieter und andere Programme erreicht nur ein getrennter Sync-Dienst. Er gleicht die interne Datenbank mit
   ihnen ab, in beide Richtungen. Was hinausgehen muss, etwa eine signierte Transaktion zum Senden, legt der Endpunkt in
   die Datenbank, und der Sync-Dienst bringt es hinaus.

In English:

1. The DFX Web Wallet (the app and packages/wallet) talks to wallet-api only. The client calls no other service
   directly: no Esplora, no mempool.space, no CoinGecko, no RPC. There are exactly two exceptions. The first exception
   (owner decisions of 2026-12-01, 2026-12-08, and 2026-12-30): the DFX login (`passkey-dfx-account.ts` of the app), the
   app's existing buy and sell flows, placing an order for the swap through DFX from the wallet (through exactly
   `PUT /v1/swap/paymentInfos`, without `includeTx`), and placing banking orders from the wallet (deposit instructions,
   buy from the balance, sell into the balance, payout, through exactly `GET /v1/fiat-balance/deposit`,
   `POST /v1/fiat-balance/buy`, `PUT /v1/fiat-balance/sell`, and `POST /v1/fiat-balance/payout`) may use the
   DFX API directly through the existing DFX login; with that login the app may also create the read-only DFX history
   credential and hand it to wallet-api (owner's order of 2026-12-08); wallet data (balances, history, and the state of
   an order included) never reaches the wallet through the DFX API, it comes only from wallet-api (see "Exceptions").
   The second exception (owner decisions D1 and D2 of 2026-12-17): the
   device's own requests of scan to pay, both only for a Lightning payment the user scanned and without a login, wallet
   data or payer data. D1: after the user's confirmation the device fetches the invoice from the DFX API itself, takes
   the host from its own fixed list and the host and link id from the scanned text, and signs only on an exact match.
   D2: for a Lightning address or an LNURL-pay of a host outside the fixed DFX list the device fetches the pay request from the scanned host and
   the invoice from the callback that pay request names, on its origin or on another public https host, and pays
   exactly that invoice. Every other
   request for it stays with the sync service (see "Exceptions").
2. Every endpoint of wallet-api reads and writes only the internal database of wallet-api. No endpoint reaches an
   external service or another program while it answers a request: no HTTP, no RPC, no websocket, no forwarding.
3. Only a separate sync service reaches external providers and other programs. It synchronises the internal database
   with them, in both directions. What has to go out, for example a signed transaction to be sent, the endpoint puts
   into the database, and the sync service takes it out.

```text
  DFX Web Wallet            wallet-api                 sync service              outside
  (app, @dfx.swiss/wallet)  (HTTP endpoints)           (own process)             (Esplora, prices, ...)

        ── HTTPS ──>   endpoint ── SQL ──> database <── SQL ── sync jobs ── HTTP/RPC/WS ──> providers
                                   (only)                      (only here)
```

## What the rule means in practice

- An endpoint answers from rows in the database. When the rows are missing or too old, it says so (for example "not
  synced yet" with the time of the last sync) instead of asking a provider.
- An endpoint may write rows: a request for data it does not have yet (an address to watch, a name to look up), or
  something that has to go out (a signed transaction). The sync service picks these rows up.
- An endpoint may wait for the database (for example until the sync service has written a row), but never for a
  provider.
- "No websocket" in rule 2 means a connection from an endpoint to the outside. The open connection from the app to
  wallet-api is allowed and required: over it every event has to reach the user in under one second
  ([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)). It is
  fed by notifications of the database, and only the sync service may subscribe to a source.
- The sync service is a process of its own. Endpoint code never imports or calls it; the two share only the database.
- Only the sync service holds an HTTP, RPC, or socket client, and only its container may reach the outside. The
  wallet-api process needs only its database.
- The Bitcoin chain data source behind the sync service on `prd` is DFX's own Electrum index (romanz/electrs next to
  DFX's Bitcoin node on the node host), and only that: tip, headers, history, unspent outputs, transactions, fees, and
  broadcast all go over the Electrum protocol; electrs passes fees and broadcasts on to its node. The sync service has
  no RPC access to Bitcoin Core. Not an external provider such as mempool.space or blockstream.info: for Bitcoin,
  customer addresses never go to a third party (owner decisions of 2026-12-01). Only the sync service talks to the
  index; the node host is internal DFX infrastructure (D5 and D6 in the migration plan). The source for EVM is the
  subject of the next section.
- Which source the sync service uses is its configuration alone; endpoints and clients do not change when it changes.
- In the client, every wallet call goes through `WalletApi` of `@dfx.swiss/core` (or `useWalletApi` of
  `@dfx.swiss/react`), which addresses only `<api>/v1/wallet/`.

## EVM: the RPC provider is reached by the sync service only

The owner's decision of 2026-12-30, verbatim, on the question whether customer addresses for EVM may go to an external
RPC provider:

> das frontend kommuniziert immer mit dem backend, niemals mit einer fremden api. das zentralisierte backend bzw
> wallet-api kommuniziert mit den RPC-Anbieter.
>
> stelle sicher dass die regel korrekt im repo dokumentiert ist

So an external RPC provider is allowed for EVM, customer addresses included, and only the backend talks to it. Within
the backend, rules 2 and 3 say which part does: the sync service, never an endpoint.

- **Client.** The app and packages/wallet never call an RPC provider or any other foreign API for EVM; they talk to
  wallet-api. This is no new exception: neither of the two exceptions below covers an EVM call.
- **Endpoints.** They read and write only the database, for EVM as well: no RPC while answering a request and no
  JSON-RPC passthrough.
- **Sync service.** Only the sync service talks to the EVM RPC provider, in both directions: it reads chain data into
  the database and broadcasts the signed transactions of the outbox. For this purpose customer addresses and signed
  transactions may go to the provider. The credentials for the provider exist only in the sync container.
- **What never goes to the provider.** The client's IP address, its login, and other customer data such as name, e-mail
  address, and account ids. This point is the application of the rule, not the owner's words: the client never calls the
  provider, and the sync service discloses only what a request to it needs.
- **Bitcoin is unchanged.** On `prd` its only source is DFX's own Electrum index, and no customer address goes to a
  third party for it (previous section).

## Exceptions

There are exactly two exceptions: the DFX login, decided by the owner on 2026-12-01 and narrowly drawn, with its
extensions of 2026-12-08 and 2026-12-30, and the device's own requests of scan to pay, decided by the owner on
2026-12-17 (the last item of this list):

- **DFX login for buy, sell, swap, and banking orders (app).** The DFX API is DFX's own core service, not a wallet data
  source. The app may sign in to it with the wallet key (`src/components/home/wallet/passkey-dfx-account.ts` in
  DFXswiss/app) and, through that login, run its existing buy and sell flows, order a swap through DFX (next item), and
  place the banking orders of the fiat balance against it: deposit instructions, a buy from the balance, a sale
  into the balance, and a payout (exactly `GET /v1/fiat-balance/deposit`, `POST /v1/fiat-balance/buy`,
  `PUT /v1/fiat-balance/sell`, and `POST /v1/fiat-balance/payout` of the DFX API; reading a balance, a history,
  or an order there is not covered). The extension to banking orders is the owner's instruction of 2026-12-08 that the
  function is completed in full. Nothing else: wallet data (balances, the fiat balances and their history included,
  history, prices, fees, the blocklist, addresses, transactions) never reaches the wallet through the DFX API, only from
  wallet-api, which the sync service fills (the fiat balances with the read-only credential of the account's DFX link, `dfx_link`, below). An order placed this way shows in the wallet only
  once the sync service has read its movements into wallet-api's database. Code of `@dfx.swiss/wallet` that reads
  wallet data through a DFX API client (`WalletDataApi`, `ChainApi`, `DfxApiClient`) stays a violation.
- **Swap through DFX (app, owner's decision of 2026-12-30).** Asked whether the swap through DFX should come into the
  wallet, which extends this exception, the owner answered, verbatim:

  > ja, swap über DFX soll in die wallet kommen

  With the same DFX login the app may order a swap at the DFX API, through exactly `PUT /v1/swap/paymentInfos`, without
  `includeTx`. The answer gives the deposit address, the amount, and the terms of that one order. Its rate, fees, and
  limits serve only to show and place this order; wallet prices and fees still come only from wallet-api. The deposit
  is paid like any payment: wallet-api prepares and submits it, and the device signs. Managing swap routes
  at the DFX API and reading a route, a swap, a history, or the state of an order there are not covered; the state of a
  swap shows in the wallet only once the sync service has read it into wallet-api's database. The exception covers DFX
  only: the client calls no DEX, no aggregator, and no RPC provider.

- **DFX history credential (app, owner's order of 2026-12-08).** With the same DFX login the app may create a
  read-only, revocable history credential of the user's DFX account at the DFX API and hand it to wallet-api
  (`PUT /v1/wallet/dfx-link`). That is all it does with it: the business transactions of the DFX account (buys, sells,
  swaps, rewards, unassigned deposits) and its fiat balances with their movements are read only by the sync service,
  with that credential, into the database of wallet-api, and the wallet shows them only from wallet-api (README.md,
  "DFX history" and "Fiat balances"). The app never reads the DFX history or the fiat balances itself for the wallet.
- **The device's own requests of scan to pay (approved decisions D1 and D2).** Requests of the device to
  a host other than wallet-api, only for a Lightning payment the user scanned, through the `get` of the app
  (`lnurlDirectCheck`), never with a login, wallet data or payer data:
  - **D1, the direct check:** for a lookup the device fetches the invoice from the DFX API itself, takes the host from
    its own fixed list and the host and link id from the scanned text, and signs only on an exact match; it checks
    after the user's confirmation, before a confirmed leaf swap and again before the package is signed. For an OpenCryptoPay link each
    check is one `GET` of the link's callback (`/v1/lnurlp/cb/<id>?amount=&quote=`); for every other lookup the `GET`
    of the pay request at the URL of the scanned text, then the `GET` of the callback it names, only on the same origin,
    without user info, and with only `amount` added. Host from `SPARK_LNURL_DIRECT_HOSTS` of `@dfx.swiss/wallet` per environment, the
    answers used only for the comparison with the package.
  - **D2, Lightning addresses and LNURL-pay of a host outside the fixed DFX list:** the device fetches the pay request from the scanned host,
    fetches the invoice from the callback that pay request names, and pays exactly that invoice: the `GET` of the pay request at the host named in the scanned text and, once
    the user entered the amount, the `GET` of the callback it names with only `amount` added, to a callback URL without
    user info, on the origin of the pay request or on another host that is itself a public name over https on the
    default port; a local host of `loc` only on the pay request's origin (DFXswiss/packages#399). The invoice is the destination the device hands to wallet-api and the only one it signs.
    wallet-api makes no request to such a host and stores no lookup of it.

  Every other request for scan to pay (a lookup, a renewal) stays with the sync service; a client change that sends
  one, that takes host or link id from a server answer, or that takes a callback from a server answer other than the
  pay request the device fetched itself, is a violation; the OpenCryptoPay callback is the one the device builds from
  the scanned link. Details: [spark-scan-to-pay.md](spark-scan-to-pay.md), section 3, and REVIEW.md, rule 8.

Spark has **no exception besides scan to pay** (owner decision of 2026-12-01, narrowed by D1 and D2 of 2026-12-17).
Its traffic runs through wallet-api and the sync service: the Breez SDK runs in the sync service, and the device only
signs, through wallet-api, and sends the requests of scan to pay above. The device still imports the SDK module for
its local signers, which open no connection; that loader stays a known violation in the client check of
DFXswiss/packages (C7). Spark is **behind its switch** `walletFamilies.spark`
(`src/config/environments/<env>.ts`, which alone says where it is on) and may be switched on only where it follows
this rule; a change that switches it on where it does not is a violation. D1 and D2 do not change that condition. Any sentence elsewhere
that keeps other Spark steps on the device is superseded by this one.

## Why

- **One source of truth.** The wallet shows what the database holds. Balances, history, fees, and prices on every
  screen come from the same rows, so two screens never disagree because two provider calls answered differently.
- **Availability.** A slow, rate-limited, or failing provider slows down or breaks the sync service, not the
  endpoints. The wallet keeps answering from the last synced state and says how old it is.
- **Security.** An endpoint that cannot reach the outside cannot be used to reach the outside: no server-side request
  forgery through LNURL, Lightning address, or proxy routes, no amplification of client requests into provider
  requests, no provider credentials in the API process.
- **Privacy.** Outside the two named exceptions (section "Exceptions") the client shows neither its addresses nor its IP
  address to a third party. Bitcoin chain data on `prd` comes from DFX's own Electrum index and Bitcoin node, so for
  Bitcoin no customer address goes to a third party. For EVM the external RPC provider gets customer addresses and
  signed transactions, but only from the sync service and without other customer data (section "EVM: the RPC provider is
  reached by the sync service only"). What the sync service asks price providers carries no customer data.
- **Replaceable sources.** Moving to another node or source touches only the sync service.
- **Testable.** Endpoints can be tested completely against a database, without network mocks.

## How the rule is enforced

| Check                                            | Where                                                         | What fails it                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Every endpoint with the outbound network blocked | `test/architecture/endpoints-offline.spec.ts`                 | An endpoint that connects anywhere but the database's host:port and the test server's own port (other ports on localhost included), resolves a name, sends UDP, or starts a program; a case whose answer is not its expected status and error code; a route (also `@All()`) without a test case, or a case for a route that does not exist |
| No network client outside the sync service       | `test/architecture/no-outbound-clients.spec.ts`               | A network or process module (`child_process`, `worker_threads`, `cluster`, `@nestjs/microservices`, ...), a package or Node.js module that is not on the allow list, or a network global outside `src/sync/`; a client package used (imported, re-exported, or loaded) outside its directory; an import of the sync service                |
| Known violations, shrinking only                 | `test/architecture/known-violations.ts`                       | A violation that is not listed; a listed violation that is gone                                                                                                                                                                                                                                                                            |
| Heavy run, never in the CI                       | `npm run check:architecture`, `test/heavy-runs.json`          | Any check above                                                                                                                                                                                                                                                                                                                            |
| `@dfx.swiss/wallet` calls no other service       | DFXswiss/packages, `packages/wallet/src/__tests__/`           | `fetch`, sockets, network modules, Breez or WalletConnect SDKs, DFX API clients other than `WalletApi`; with its own list of known violations                                                                                                                                                                                              |
| `WalletApi` addresses only `<api>/v1/wallet/`    | DFXswiss/packages, `packages/core/src/__tests__/`             | A `WalletApi` call or a `WalletApiUrl` entry outside `wallet/`                                                                                                                                                                                                                                                                             |
| The app's wallet calls no other service          | DFXswiss/app, `src/__tests__/passkey-wallet-api-only.test.ts` | The same as for `@dfx.swiss/wallet`, and a `WalletApi` of the app that leaves `<api>/v1/wallet/`                                                                                                                                                                                                                                           |
| Review                                           | [REVIEW.md](../REVIEW.md)                                     | Any deviation is a defect                                                                                                                                                                                                                                                                                                                  |

Run the checks of this repository with `npm run check:architecture`. It is the heavy run `architecture` of
`test/heavy-runs.json` and never runs in the CI, neither by itself nor by hand (CONTRIBUTING.md, "Heavy test runs"): the
nightly measuring run of agent.dfx.swiss and `node scripts/heavy-runs/run.js architecture` start it, and the CI judges its
row in `docs/test-results.csv`. The endpoint test needs a Postgres database that it wipes, named by
`ARCHITECTURE_TEST_DATABASE_URL`, for example:

```bash
docker run -d --name wallet-architecture -e POSTGRES_USER=wallet -e POSTGRES_PASSWORD=wallet \
  -e POSTGRES_DB=wallet_architecture -p 127.0.0.1:5432:5432 postgres:16
ARCHITECTURE_TEST_DATABASE_URL=postgres://wallet:wallet@127.0.0.1:5432/wallet_architecture \
  ENVIRONMENT=loc npm run check:architecture
```

## Current state

Today's code does not follow this rule yet. Every violation is listed in `test/architecture/known-violations.ts` (and,
for `@dfx.swiss/wallet`, in its own list in DFXswiss/packages); the checks pass with exactly these and stay visible
about them. [sync-migration-plan.md](sync-migration-plan.md) lists every violation with file and line and the migration
in steps, one pull request each; each step removes its entries from the list. No new violation may be added in the
meantime: the checks fail on it, and a pull request that adds an outbound call to an endpoint, a direct call to another
service in the client, or an entry to a list of known violations is rejected.

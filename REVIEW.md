# Review

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Its guidelines stay in force. The checklist below comes first in every
review of this repository.

## Architecture rule

The rule is [docs/architecture-rule.md](docs/architecture-rule.md). **Any deviation from it is a defect.** It is
blocking, it is never a hint, and it is not waived because the code existed before or because the migration
([docs/sync-migration-plan.md](docs/sync-migration-plan.md)) has not reached that place yet: a pull request may remove
violations, it may not add or extend one.

Check every pull request for each of these points; each one that is not met is a defect:

1. No endpoint (controller, guard, interceptor, pipe, filter, or any service it calls) reaches anything but the database
   of wallet-api while it answers a request: no HTTP, no RPC, no websocket, no DNS lookup, no forwarding, no call of
   another program, also not "only as a fallback", "only on a cache miss", or "only in one environment".
2. Data an endpoint needs from outside is read from a table that the sync service fills. When it is missing or too old,
   the endpoint says so (with the time of the last sync) or writes a request row; it does not fetch it.
3. Whatever has to go out (a signed transaction, a lookup) is written to the database by the endpoint and taken out by
   the sync service.
4. HTTP, RPC, and socket clients, provider settings, and provider credentials exist only in `src/sync/` and in the sync
   container. Code outside `src/sync/` does not import `src/sync/`. Adding a package or Node.js module to the allow list
   of `test/architecture/no-outbound-clients.spec.ts` needs the same review as a change of the rule.
5. The light checks of CONTRIBUTING.md passed on the head of the pull request. A light check skipped on a draft without
   the label `ci` is the expected skip of the CI start rule and no evidence that it passed; ready for review starts no
   run, so the light checks of a draft come only from the label `ci` (a commit pushed to a draft without `ci` gives
   another skipped run). A pull request held Ready (the A38
   guard's write hold) whose newest light checks are skipped must not be merged: it first gets the label `ci` or a new
   commit and a real `success` run. `npm run check:architecture` and
   `npm run test:sync` ("Architecture" and "Sync tests" of `.github/workflows/wallet-api-heavy.yml`) are heavy suites
   that start only by hand (CONTRIBUTING.md, "CI start rule") and are no required check; when one was started for the
   head, a failure is a defect.
6. `test/architecture/known-violations.ts` only shrinks. An added entry is a defect; an entry whose violation the pull
   request removes is removed in the same pull request (the check fails otherwise).
7. Every route has a case in `test/architecture/endpoints-offline.spec.ts`, with the status and error code its endpoint
   answers when the request reaches its logic. A pull request that adds a route adds its case.
8. Client changes (`@dfx.swiss/core`, `@dfx.swiss/wallet`, the app) address only wallet-api (`<api>/v1/wallet/`), never
   a provider or another service. The only exception is the one named in rule 1: the DFX login
   (`passkey-dfx-account.ts` of the app), the app's existing buy and sell flows, and, through that login, the four
   banking-order routes of the fiat balance (exactly `GET /v1/fiat-balance/deposit` for deposit instructions,
   `POST /v1/fiat-balance/buy` for a buy from the balance, `PUT /v1/fiat-balance/sell` for a sale into the balance, and
   `POST /v1/fiat-balance/payout` for a payout) may use the DFX API directly, and with that login the app may create the
   read-only DFX history credential and hand it to wallet-api (README.md, "DFX history" and "Fiat balances"; the sync
   service reads the business transactions and the fiat balances with it). Wallet data never comes through it:
   balances and history, the business transactions, the fiat balances, their history, and the state of an order
   included, come only from wallet-api. DFX API use in the wallet outside that login, those flows, and those four
   routes (a new swap flow, or reading a balance, a history, or an order from the DFX API, for example) is not covered.
   There is no exception for Spark: it stays off by configuration until its traffic runs through wallet-api and the
   sync service; a change that switches it on before that is a defect.
9. A document that contradicts the rule is corrected in the same pull request.

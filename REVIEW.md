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
5. When the light checks of CONTRIBUTING.md start and what a merge needs of them is defined in the A38 method, chapters
   [Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks)
   and [Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges).
   `npm run check:architecture` and
   `npm run test:sync` are heavy and never run in the CI (CONTRIBUTING.md, "Heavy test runs"). A change that starts a
   heavy check in a workflow, also only by hand, is a defect; so is a failure of a heavy run of the head.
6. `test/architecture/known-violations.ts` only shrinks. An added entry is a defect; an entry whose violation the pull
   request removes is removed in the same pull request (the check fails otherwise).
7. Every route has a case in `test/architecture/endpoints-offline.spec.ts`, with the status and error code its endpoint
   answers when the request reaches its logic. A pull request that adds a route adds its case.
8. Client changes (`@dfx.swiss/core`, `@dfx.swiss/wallet`, the app) address only wallet-api (`<api>/v1/wallet/`), never
   a provider or another service. There are two exceptions. The first is the one named in rule 1: the DFX login
   (`passkey-dfx-account.ts` of the app), the app's existing buy and sell flows, and, through that login, the order
   of a swap through DFX (exactly `PUT /v1/swap/paymentInfos`, without `includeTx`) and the four banking-order routes
   of the fiat balance (exactly `GET /v1/fiat-balance/deposit` for deposit instructions,
   `POST /v1/fiat-balance/buy` for a buy from the balance, `PUT /v1/fiat-balance/sell` for a sale into the balance, and
   `POST /v1/fiat-balance/payout` for a payout) may use the DFX API directly, and with that login the app may create the
   read-only DFX history credential and hand it to wallet-api (README.md, "DFX history" and "Fiat balances"; the sync
   service reads the business transactions and the fiat balances with it). Wallet data never comes through it:
   balances and history, the business transactions, the fiat balances, their history, and the state of an order
   included, come only from wallet-api. DFX API use in the wallet outside that login, those flows, that swap
   route, and those four routes (another swap route, or reading a balance, a history, or an order from the DFX API, for
   example) is not covered.
   Spark has no exception besides the second one below: its switch `walletFamilies.spark` may be on only where its
   traffic runs through wallet-api and the sync service; a change that switches it on where it does not is a defect. The
   second exception does not change that condition.
   The second exception is the direct check of scan to pay (owner decision D1 of 17.12.,
   [docs/spark-scan-to-pay.md](docs/spark-scan-to-pay.md), section 3): after the user confirmed a payment of a lookup of
   a scanned DFX payment link, the device asks the DFX API itself before a confirmed leaf swap and again before it signs
   the package, and goes on only if the answer's invoice is the one of the package. For an OpenCryptoPay link each check
   is one `GET` of the link's callback (`/v1/lnurlp/cb/<id>?amount=&quote=`); for every other lookup it is the `GET` of
   the pay request at the URL of the scanned text, then the `GET` of the callback that answer names, only on the same
   origin, without user info, and with only `amount` added. Host and link id come from the scanned text, never from a server answer, and
   the host from the fixed list per environment in `@dfx.swiss/wallet` (`SPARK_LNURL_DIRECT_HOSTS`); the requests carry
   no login, no wallet data and no payer data, and their answers are used for this check only. For a Lightning address
   or an LNURL-pay of a third-party server (approved decision D2, reversed flow) the device itself sends the `GET` of the
   pay request to the host named in the scanned text and, once the user entered the amount, the `GET` of the callback
   that pay request names, with only `amount` added, to a callback URL without user info, on the origin of the pay
   request or on another host that is itself a public name over https on the default port; a local host of `loc` only
   on the pay request's origin (DFXswiss/packages#399); the invoice it gets is the
   one it hands to wallet-api as the destination and the only one it signs. wallet-api makes no request to such a host
   and stores no lookup of it. Every other DFX API request of the wallet for scan to pay (a lookup, a renewal) stays
   with the sync service; a client change that sends one, that takes host or link id from a server answer, or that
   takes a callback from a server answer other than the pay request the device fetched itself, is a defect; the
   OpenCryptoPay callback is the one the device builds from the scanned link.
9. A document that contradicts the rule is corrected in the same pull request.

## Every event in under one second, event-based

The rule is in CONTRIBUTING.md,
["Hard rule: every event reaches the user in under one second, event-based"](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
Ask of every diff: **how does the user learn of a change on each path this diff introduces or modifies, and does any step
of it wait for a schedule (cron, timer, polling) where it should be pushed?** A step that waits is a blocking defect,
never a hint. Such paths exist today ([docs/sync-service.md](docs/sync-service.md#process) lists those of the sync
service); under point 8 of the rule they are defects themselves and excuse no new one. Each of these, added or changed by
the diff, is a blocking defect as well:

1. A path that stores a change the user sees and does not tell the open app at once over `GET /v1/wallet/events`, or that
   leaves the sync service to find a request at its next interval instead of waking it with a `NOTIFY`.
2. A reload that only answers stored rows instead of making the sync service compare with the source (a request row and a
   `NOTIFY`; the endpoint itself never calls the source), or one whose progress the client cannot see.
3. A subscription or stream that stays down after a break, or that comes back without the events of the gap.
4. A periodic comparison with no event path next to it, or one that repairs a lost event without logging the defect.
   Point 7 of the rule applies instead where a source provably has no events.
5. A claim that a source has no events without what point 7 of the rule asks of the pull request. The owner's decision has
   to be there before the merge.

A diff that only touches a file with an existing violation, without adding or changing such a path, is not blocked by
it; name the violation as a defect to be repaired.

## Every API call within the maximum of its endpoint

The rule is defined in the A38 method, chapter
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times); the facts of this
repository are in CONTRIBUTING.md, "Every API call within the maximum of its endpoint", and
[docs/response-time-rule.md](docs/response-time-rule.md). Each of these is a defect as well:

1. A pull request that adds or changes a call, or a statement behind it, without figures that show every single request
   holds the maximum of its endpoint at a volume like production's; figures from an empty or small database are no proof.
2. An endpoint left out of the rule, and a maximum above the default whose reason does not name why the nature of the call
   needs it and what bounds it. That the call is slow today is no reason.
3. A test, or a shared setup of tests, that fails because a request, a statement or other work took longer than a time
   bound ([A38, Tests, result lists and coverage](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#tests-result-lists-and-coverage)):
   only the measurement of the response times judges the rule.

## Portfolio by asset

1. A change that violates the rule in README.md,
   ["Balances by asset, never by blockchain"](README.md#balances-by-asset-never-by-blockchain), or extends one of the
   known deviations named there, is a defect.

## Switch changes

The rule is defined in the A38 method,
[Pull request quality rules](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-quality-rules),
rule 6. The switch lines of this repository are in `src/config/environments/<env>.ts` (CONTRIBUTING.md, "Switch
changes"). Structural tests that hold whatever the values are (every key in every file, boolean values, an unknown
environment refused, `stg.ts` equal to `prd.ts`) pin no shipped value.

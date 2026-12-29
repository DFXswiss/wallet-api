# Every API call of app.dfx.swiss within 100 ms

This is the decision record of this repository for the rule that the A38 method defines (section 1). The section "Every
API call within 100 ms" of [CONTRIBUTING.md](../CONTRIBUTING.md) names its facts here, and every review checks it.

## Scope

The 100 ms rule applies to app.dfx.swiss in full, and so to every call of this service that app.dfx.swiss sends. The
API is built to be fast: the noise of CI runners never excuses a call over the bound.

The history of the rule is rule E-87 and ADR-1191 of DFXswiss/agent. DFXswiss/app holds the same rule for its pages
(`docs/100-ms-rule.md` there), and front-api holds it for the routes it answers itself (its README).

## Decision

### 1. The rule

The rule is defined in the A38 method, chapter
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times). In this repository it holds
for every call of this service that app.dfx.swiss sends (`/v1/wallet/*` through front-api). A database statement behind
such a call that alone takes longer than 100 ms breaks the rule, also when the call answers in time by chance. The sync
service and the other jobs are no calls, but they must not hold a connection, a lock or another resource a call needs so
long that the call waits beyond the bound.

### 2. What is measured

The measure starts when the service has received the request line and the headers and ends when it has handed the last
byte of the answer to the transport. Everything in between counts: waiting for the event loop or a database
connection, receiving the body, the session check, every statement, every call to another system (a chain backend, a
price source, Spark) and sending the answer.

The service logs this measure per request, when its response closes (`src/common/request-time.ts`):

```text
response-time 2026-01-31T08:58:08.537Z 3.377ms 200 GET /v1/wallet/history/{id}/receipt
```

The line holds the time of day the response closed, the duration, the status, the method and the route by its pattern,
and nothing else the client sent; `unmatched` is a request no route took, also one answered before a route could take it
(a body the JSON parser refuses, a CORS preflight). A connection that closed before the last byte ends the line with
`aborted`; when no answer had begun, its status is only the one set so far (200, or that of the route), not one the
client got. An event stream ends it with `stream`, whoever closed it: the time it stayed open is no answer time. When
the live account events hand their first event to the transport, they log a line that ends with `opened`; its time is the
value of their row in the list of `docs/response-times.csv` and its [entries](response-times/README.md), and it grants no exemption (section 3). The clock starts when the HTTP parser hands over the request, so a wait in the socket before that, while the event loop is
busy, is not in the figure, and a request the parser refuses leaves no line.

### 3. Rebuild, never exempt

Work that needs longer is rebuilt so that the call answers within the bound: an index or a better query, a figure the
sync service keeps up to date in the database, a result prepared in the background and stored, accept and return, or a
call to another system moved out of the request into a job whose result the request reads.

Besides what the A38 method forbids (section 1), not allowed: a list of exemptions that anyone other than the owner
fills; measuring something narrower than section 2; dropping data or cutting an answer below what the wallet needs.

This decision grants no exemption. Three kinds of call of this service do not end with an answer within 100 ms by
their nature: the live account events (`text/event-stream`), a channel that stays open; a route that waits on purpose
for another actor (the long poll `GET /v1/wallet/spark/sign-requests` with `waitSeconds`, up to 25 s); and a route that
answers a whole file, whose size the file sets (the CoinTracking export `GET /v1/wallet/history/export/cointracking`,
the PDF receipt `GET /v1/wallet/history/:id/receipt` and the Bitcoin receipt
`GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt`). Only the owner
decides an exemption for them; until then each is open. The proposal is that the opening, the preparation of every
event and the answer once the awaited event is there hold the bound, while the time the channel stays open or the
route waits does not count; and that a file is small enough to hold the bound, or gets a bound in bytes for the owner
to decide.

A pull request that adds or changes a call, or a statement behind it, shows that it holds the bound at a volume like
production's (the rows of the tables it reads, as production has them); a measurement on an empty or small database is
no proof.

### 4. A violation is a product defect

What a call over the bound is and that it is repaired is defined in the A38 method (section 1); here the same holds for
a statement over the bound. It is repaired in a pull request of its own, with the figures before and after, measured as
section 2 says. It is never repaired behind a feature switch, and the repair never waits for another feature. It is
never explained with the noise of a CI runner: the calls are made fast enough to stay far under 100 ms on the runners
the CI uses.

### 5. What the rule requires of its enforcement

The rule is judged by the measurement of the response times alone, never by a test (A38, chapter
[Tests, result lists and coverage](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#tests-result-lists-and-coverage)):
`scripts/response-times/measure.js` measures each call as section 2 says, and its value stands in
`docs/response-times.csv` (CONTRIBUTING.md, "Affected tests and response times"). No test of this repository fails for
a time. The rule requires the following. The duration of every request is recorded (section 2), and the measurement
measures the whole request of every call on a new, small database and names each value over 100 ms
(`node scripts/response-times/check.js`); the rest are requirements, not things that exist:

- The measurement of the response times also measures every statement behind a call and names each one over 100 ms,
  and it measures at a volume like production's.
- The service records the duration of every request, per route, as section 2 measures it, and of every statement,
  without bodies, parameters or secrets; a metric of these durations and an alarm for every single request and
  statement over the bound; a view of the routes and statements that broke it recently.
- A statement timeout and pool settings that fit the rule, a bound on every wait for a lock inside a request, and a
  bound on identical work that runs at the same time.
- The inventory below lists every call with its measured figures, every known violation with the pull request that
  repairs it, and the open calls, until it lists none.

## Inventory

Measured 2026-12-17 on `develop` (b1b46a3) in the full-stack harness of DFXswiss/app, while a signed-in customer and a
staff member opened every page of the app: the app called only `GET /v1/wallet/config`, which answered in 6.1 to
6.7 ms in the browser through front-api.

- Known violations: `POST /v1/wallet/bitcoin/:blockchain/submit` waits inside the request for the broadcaster, up to
  `DEFAULT_SUBMIT_TIMING.waitMs` (5,000 ms), for every payment; with the wait set to 300 ms and no broadcaster it took
  307.0 to 313.8 ms for an ordinary payment, and 5.0 to 6.7 ms with the wait set to 0
  (`test/send/bitcoin-speed-up-volume.db-spec.ts` on `e32b3b5`, 300,000 rows per table). No pull request repairs it
  yet: issue #248.
- Known violations: `POST /v1/wallet/ultra/:blockchain/submit` waits inside the request for the broadcaster of the sync
  service in the same way (`BitcoinSendService.waitForResult`), for every payment. It took 5,014.3 ms on 2026-12-24
  (`scripts/response-times/measure.js`, a new database, a work VM of 1 core, no sync service running). This figure
  shows an outage of the sync service, when the request waits its full 5,000 ms and answers 202 `queued`; the time with
  the service running is not measured. No pull request repairs it yet.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/account` writes on every request (`requestWatchedAddresses`
  in `src/bitcoin/chain/chain.store.ts` sets `last_requested_at`), so its COMMIT waits for the WAL flush; with
  `bitcoinSpeedUp` off one request took 137.1 ms, its COMMIT 123.1 ms with 12 ticks of iowait, once in 70 baseline
  runs (`test/send/bitcoin-speed-up-volume.db-spec.ts` with `SPEED_UP_BASELINE=1` on `1b24cc7`, 300,000 rows per
  table, a work VM of 1 core). No pull request repairs it yet: issue #250.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/account` with `bitcoinSpeedUp` on took 110.5 ms once, in run
  15 of 15 (`test/send/bitcoin-speed-up-volume.db-spec.ts` on `952a801`, 300,000 rows per table, a work VM of 1 core and
  2 GiB shared by the app, the test and Postgres 16); its recorded split: the main thread ran 15.3 ms and waited 89.0 ms
  for the core, the app's other threads ran 41.2 ms, one major garbage collection of 17.0 ms, the Postgres backend
  8.0 ms, the test process 0 ms, 4 ticks at nice <= 0, iowait 0, steal 0. On `9381643` the same request with 100 rows
  x 1 parent of 9,353 bytes took 163.4 ms once, without a split. On the CI's runners (heavy run 51421961995 of
  `.github/workflows/wallet-api-heavy.yml` on `8011f76`, GitHub-hosted runner, the volume test in the in-band run of
  the whole sync suite, its first execution there) the same request with 100 rows x 200 confirmed inputs (beyond 1,500
  lookups) took 113.7 ms once, its split: wall 113.7 ms, the app's process 11.6 ms of CPU, its main thread 11.0 ms.
  The cause is not established. Missing: repeated runs of the volume test on the CI's runners (at least 15) and a trace
  of where the wall time beyond the CPU time goes. No pull request repairs it yet: issue #251.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/incoming/:txid/speed-up` of a child of a parent with 24
  ancestors of 15,987 bytes took 180.7 ms once, in the same heavy run 51421961995 on `8011f76` (GitHub-hosted runner,
  `test/send/bitcoin-speed-up-volume.db-spec.ts` in the in-band run of the whole sync suite), without a split recorded
  in figures; the test's output named garbage collection events in it. The cause is not established. Missing:
  repeated runs of the volume test on the CI's runners (at least 15) with the split of each slow request, and a trace.
  No pull request repairs it yet: issue #258.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/prepare` with 20,000 live prepared payments on the blockchain.
  The cause is one statement, `SpendTransaction.spendableOutputs` (`src/bitcoin/bitcoin-send.store.ts`): it reads every
  live prepared payment of the blockchain, whichever account made it, and took up to 130.4 ms alone. Measured on
  2026-12-29 (150,000 rows per table read, the app in a process of its own on a test VM of 1 core it shares with the
  test and Postgres 16, three runs): with 50 given addresses and one input 43.3 to 207.2 ms, 2 of 90 requests over
  100 ms; with the `importId` of a wallet of 940 addresses and 1,000 coins 55.0 to 92.1 ms with one input (none of 180
  over), 67.8 to 132.2 ms with about 90 inputs (3 of 90) and 81.2 to 129.4 ms with 198 inputs (15 of 90). Without the
  time of this statement, recorded for each request, the slowest took 21.2 ms with given addresses and 71.3 ms with
  `importId`. Production's number of live prepared payments was not read. No pull request repairs it yet.
- Known violations: a request that writes waits in its COMMIT for the WAL flush, as `account` does above (issue #250).
  Measured on 2026-12-29 in the same way with 300 live prepared payments: `POST /v1/wallet/bitcoin/:blockchain/prepare`
  took 152.1 ms once, its COMMIT 97 ms with 90 ms of iowait, and `POST /v1/wallet/wallets/:id/device` took 152.1 ms
  once in 1,659 requests, its COMMIT 132 ms. Of the 2,750 requests of `prepare` in these nine runs five more were over
  100 ms (116.5 to 235.7 ms): in three of them the test process held the only core for 80 to 171 ms while the service
  waited for it; for the other two (205 and 235.7 ms, 35 and 50 ms of CPU of the service, no statement over 10 ms) this
  was not recorded. All others took at most 81.7 ms. No pull request repairs it yet.
- Open calls: the live account events, `GET /v1/wallet/spark/sign-requests` with `waitSeconds`,
  `GET /v1/wallet/history/export/cointracking`, `GET /v1/wallet/history/:id/receipt` and
  `GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt` (section 3).
- Not measured: the calls of the DFX Web Wallet behind a passkey sign-in, which needs a passkey ceremony, production's
  figures, and a volume like production's.
